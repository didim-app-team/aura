//! aura-gateway — HTTP surface with JetStream publish + Core SSE pump.

use aura_gateway::{
    authorize_ws, build_resolve_request, connect_with_retry, event_release_target, handle_quota_rpc,
    handle_submit_http_with_runtime, handle_control_http, is_terminal_ag_ui,
    is_terminal_invoke_event, normalize_stream_to_ag_ui,
    release_inflight_from_event, runtime_stamp_from_resolve, stamp_missing_seqs,
    stream_payload_is_terminal, InflightReleaseOnce, JetStreamKv, Limits, NatsConnectPolicy,
    ApprovalSigner, Authn, Principal, RunRegistry, RunSpans, SseCancelRelease, TenantRateLimiter,
    RPC_CONTROL_RESOLVE, TASK_AGENT_INVOKE,
};
use aura_otel::trace::{Exporter, TRACEPARENT_HEADER};
use async_nats::jetstream;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use bytes::Bytes;
use futures_util::stream::{self, StreamExt};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, Notify};

struct RunHub {
    frames: Mutex<Vec<String>>,
    notify: Notify,
    done: AtomicBool,
    /// Shared one-shot release for stream terminal + SSE cancel.
    release: Mutex<Option<Arc<InflightReleaseOnce>>>,
    /// Monotonic seq cursor for SSE/WS when upstream omits `seq` (legacy / stale archive).
    next_seq: Mutex<u64>,
}

struct AppState {
    authn: Authn,
    /// `None` = no key: tool approvals cannot be granted, only rejected.
    signer: Option<ApprovalSigner>,
    registry: RunRegistry,
    limiter: TenantRateLimiter,
    nats: Option<async_nats::Client>,
    js: Option<jetstream::Context>,
    /// Per-run buffered fan-out (Core is lossy; SSE may attach late).
    streams: Mutex<HashMap<String, Arc<RunHub>>>,
    run_spans: Arc<RunSpans>,
}

#[tokio::main]
async fn main() {
    let authn = authn_from_env();
    let now = Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    });

    let nats_url = std::env::var("NATS_URL").unwrap_or_else(|_| "nats://127.0.0.1:4222".into());
    // Without NATS the gateway still answers health checks, so a wrong TLS setup must stop the rollout.
    if let Err(e) = aura_nats::connect_options_from_env() {
        eprintln!("aura-gateway: NATS TLS setup: {e}");
        std::process::exit(1);
    }
    let (nats, js) = match connect_with_retry(NatsConnectPolicy::default(), || {
        let url = nats_url.clone();
        async move { aura_nats::connect_from_env(&url).await }
    })
    .await
    {
        Ok(client) => {
            let js = jetstream::new(client.clone());
            tracing::info!("nats connected {nats_url}");
            (Some(client), Some(js))
        }
        Err(e) => {
            tracing::error!(
                "nats connect failed after retries ({nats_url}): {e} — publish/SSE live path unavailable"
            );
            (None, None)
        }
    };

    let state = Arc::new(AppState {
        authn,
        signer: signer_from_env(),
        registry: RunRegistry::new(),
        limiter: TenantRateLimiter::new(JetStreamKv::new(js.clone()), Limits::default(), now),
        nats: nats.clone(),
        js,
        streams: Mutex::new(HashMap::new()),
        run_spans: Arc::new(RunSpans::new(4096, Duration::from_secs(3600))),
    });

    if let Some(nc) = nats {
        let spans = Exporter::spawn(nc.clone(), "aura-gateway", 1024, Duration::from_secs(1));
        spawn_done_error_release(nc, state.limiter.clone(), state.run_spans.clone(), spans);
    }

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/", post(quota_rpc))
        .route("/rpc", post(quota_rpc))
        .route("/v1/agent/invoke", post(invoke))
        .route("/v1/runs/{run_id}/events", get(sse_events))
        .route("/v1/runs/{run_id}/ws", get(ws_authorize))
        .route("/v1/runs/{run_id}/control", post(control_uplink))
        .with_state(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    tracing::info!("aura-gateway listening on {addr}");
    axum::serve(listener, app).await.unwrap();
}

/// Secret `aura-hitl-signing` (hitl-approval.md §5). A key that is set but unreadable stops the
/// start: running on would turn every approval into a 503 with no visible cause.
fn signer_from_env() -> Option<ApprovalSigner> {
    let pem = std::env::var("AURA_HITL_SIGNING_KEY").ok().filter(|s| !s.trim().is_empty());
    let Some(pem) = pem else {
        eprintln!("aura-gateway: AURA_HITL_SIGNING_KEY not set — tool approvals cannot be granted");
        return None;
    };
    let signer = ApprovalSigner::from_pem(&pem).unwrap_or_else(|e| {
        eprintln!("aura-gateway: {e}");
        std::process::exit(1);
    });
    eprintln!(
        "aura-gateway: tool approvals signed with kid={} public_key={}",
        signer.kid(),
        signer.public_key_base64()
    );
    Some(signer)
}

/// rpc-bridge → Service HTTP for `aura.rpc.gateway.quota` (peek/reset only).
async fn quota_rpc(
    State(state): State<Arc<AppState>>,
    body: axum::body::Bytes,
) -> impl IntoResponse {
    let req: Value = serde_json::from_slice(&body).unwrap_or(json!({}));
    let (status, payload) = handle_quota_rpc(&req, &state.limiter).await;
    (
        axum::http::StatusCode::from_u16(status).unwrap_or(axum::http::StatusCode::OK),
        Json(payload),
    )
}

fn authn_from_env() -> Authn {
    let bypass = std::env::var("AURA_AUTHN_BYPASS").ok();
    let secret = std::env::var("AURA_HMAC_SECRET").ok();
    let authn = Authn::from_vars(bypass.as_deref(), secret.as_deref()).unwrap_or_else(|e| {
        eprintln!("aura-gateway: {e}");
        std::process::exit(1);
    });
    if let Some(w) = authn.warning() {
        eprintln!("aura-gateway: WARNING {w}");
    }
    authn
}

fn principal_from(authn: &Authn, headers: &axum::http::HeaderMap) -> Principal {
    let get = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    authn.principal(get("authorization"), get("x-aura-tenant-id"), get("x-aura-principal-id"))
}

/// Backup path: JetStream/Core done|error events → idempotent release.
fn spawn_done_error_release(
    nats: async_nats::Client,
    limiter: TenantRateLimiter,
    run_spans: Arc<RunSpans>,
    spans: Exporter,
) {
    for subject in [
        "aura.events.agent.invoke.done",
        "aura.events.agent.invoke.error",
    ] {
        let nc = nats.clone();
        let lim = limiter.clone();
        let (run_spans, spans) = (run_spans.clone(), spans.clone());
        let subj = subject.to_string();
        tokio::spawn(async move {
            let Ok(mut sub) = nc.subscribe(subj.clone()).await else {
                tracing::warn!("done/error release subscribe failed: {subj}");
                return;
            };
            while let Some(msg) = sub.next().await {
                if !is_terminal_invoke_event(msg.subject.as_str()) {
                    continue;
                }
                let Ok(body) = serde_json::from_slice::<Value>(&msg.payload) else {
                    continue;
                };
                let Some((tenant_id, run_id)) = event_release_target(&body) else {
                    continue;
                };
                let error = msg.subject.as_str().ends_with(".error").then(|| body["error"].as_str().unwrap_or("agent_error"));
                if let Some(span) = run_spans.close(run_id, error) {
                    spans.record(span);
                }
                let _ = release_inflight_from_event(msg.subject.as_str(), tenant_id, run_id, &lim)
                    .await;
            }
        });
    }
}

async fn attach_release(hub: &RunHub, once: Arc<InflightReleaseOnce>) {
    let mut slot = hub.release.lock().await;
    if slot.is_none() {
        *slot = Some(once);
    }
}

async fn hub_release_once(hub: &RunHub) {
    let once = hub.release.lock().await.clone();
    if let Some(once) = once {
        once.release_once().await;
    }
}

async fn ensure_run_pump(
    state: &Arc<AppState>,
    run_id: &str,
    subject: &str,
    release: Option<Arc<InflightReleaseOnce>>,
) -> Arc<RunHub> {
    {
        let guard = state.streams.lock().await;
        if let Some(hub) = guard.get(run_id) {
            if let Some(once) = release {
                attach_release(hub, once).await;
            }
            return hub.clone();
        }
    }
    let hub = Arc::new(RunHub {
        frames: Mutex::new(Vec::new()),
        notify: Notify::new(),
        done: AtomicBool::new(false),
        release: Mutex::new(release),
        next_seq: Mutex::new(0),
    });
    {
        let mut guard = state.streams.lock().await;
        if let Some(existing) = guard.get(run_id) {
            if let Some(once) = hub.release.lock().await.clone() {
                attach_release(existing, once).await;
            }
            return existing.clone();
        }
        guard.insert(run_id.to_string(), hub.clone());
    }

    if let Some(nc) = state.nats.clone() {
        let hub_bg = hub.clone();
        let subject = subject.to_string();
        let state_bg = state.clone();
        let run_id_bg = run_id.to_string();
        tokio::spawn(async move {
            let Ok(mut sub) = nc.subscribe(subject).await else {
                hub_bg.done.store(true, Ordering::SeqCst);
                hub_bg.notify.notify_waiters();
                hub_release_once(&hub_bg).await;
                return;
            };
            while let Some(msg) = sub.next().await {
                let data = String::from_utf8_lossy(&msg.payload).to_string();
                let terminal = stream_payload_is_terminal(&data);
                let client_frames: Vec<String> = match serde_json::from_str::<Value>(&data) {
                    Ok(frame) => {
                        let events = normalize_stream_to_ag_ui(&frame);
                        let mut next = hub_bg.next_seq.lock().await;
                        stamp_missing_seqs(events, &mut next)
                            .into_iter()
                            .inspect(|e| state_bg.registry.observe(&run_id_bg, e))
                            .filter_map(|e| serde_json::to_string(&e).ok())
                            .collect()
                    }
                    Err(_) => vec![data],
                };
                {
                    let mut frames = hub_bg.frames.lock().await;
                    frames.extend(client_frames);
                }
                hub_bg.notify.notify_waiters();
                if terminal {
                    // 종료: run.completed / error → release
                    hub_release_once(&hub_bg).await;
                    hub_bg.done.store(true, Ordering::SeqCst);
                    hub_bg.notify.notify_waiters();
                    break;
                }
            }
            // Subscription ended without terminal (lost stream) — still free the slot.
            hub_release_once(&hub_bg).await;
            hub_bg.done.store(true, Ordering::SeqCst);
            hub_bg.notify.notify_waiters();
        });
    }
    hub
}

async fn resolve_runtime_stamp(
    nats: &async_nats::Client,
    principal: &Principal,
    agent: &str,
    version: &str,
) -> Result<aura_gateway::ResolvedRuntime, (u16, Value)> {
    let req = build_resolve_request(principal, agent, version);
    let payload = Bytes::from(serde_json::to_vec(&req).unwrap_or_default());
    let msg = nats
        .send_request(
            RPC_CONTROL_RESOLVE,
            async_nats::Request::new()
                .timeout(Some(Duration::from_secs(5)))
                .payload(payload),
        )
        .await
        .map_err(|e| {
            (
                502,
                json!({ "error": format!("resolve_transport:{e}"), "retry_after_ms": 1000 }),
            )
        })?;
    let done: Value = serde_json::from_slice(&msg.payload).map_err(|e| {
        (
            502,
            json!({ "error": format!("resolve_decode:{e}") }),
        )
    })?;
    runtime_stamp_from_resolve(&done).map_err(|e| (e.status, json!({ "error": e.message })))
}

async fn invoke(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> (axum::http::StatusCode, Json<Value>) {
    let principal = principal_from(&state.authn, &headers);
    let agent = body.get("agent").and_then(|v| v.as_str()).unwrap_or("");
    let version = body.get("version").and_then(|v| v.as_str()).unwrap_or("");

    let resolved = if let Some(nc) = state.nats.as_ref() {
        if agent.is_empty() || version.is_empty() {
            None
        } else {
            match resolve_runtime_stamp(nc, &principal, agent, version).await {
                Ok(r) => Some(r),
                Err((status, err)) => {
                    return (
                        axum::http::StatusCode::from_u16(status)
                            .unwrap_or(axum::http::StatusCode::BAD_GATEWAY),
                        Json(err),
                    );
                }
            }
        }
    } else {
        None
    };

    let js = state.js.clone();
    let state_pump = state.clone();
    let tenant_for_release = principal.tenant_id.clone();
    let limiter_for_release = state.limiter.clone();
    let run_spans = state.run_spans.clone();
    let incoming_tp = headers.get(TRACEPARENT_HEADER).and_then(|v| v.to_str().ok()).map(str::to_string);
    let (status, out) = handle_submit_http_with_runtime(
        &body,
        &principal,
        &state.registry,
        &state.limiter,
        resolved.as_ref(),
        move |subject, task| {
            let Some(js) = js else {
                return Err("nats_unavailable".into());
            };
            let run_id = task
                .get("run_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let stream_subject = format!("aura.stream.{run_id}");
            let once = InflightReleaseOnce::new(
                limiter_for_release.clone(),
                tenant_for_release.clone(),
                run_id.clone(),
            );
            // Start Core pump BEFORE JetStream publish so early frames are buffered.
            tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(async {
                    let _ =
                        ensure_run_pump(&state_pump, &run_id, &stream_subject, Some(once)).await;
                    tokio::time::sleep(Duration::from_millis(40)).await;
                })
            });
            let payload = Bytes::from(serde_json::to_vec(&task).unwrap_or_default());
            let mut task_headers = async_nats::HeaderMap::new();
            if let Some(tp) = run_spans.open(&task, incoming_tp.as_deref()) {
                task_headers.insert(TRACEPARENT_HEADER, tp.as_str());
            }
            tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(async {
                    js.publish_with_headers(subject, task_headers, payload)
                        .await
                        .map_err(|e| format!("nats_publish_failed:{e}"))?
                        .await
                        .map_err(|e| format!("nats_publish_ack_failed:{e}"))?;
                    Ok::<(), String>(())
                })
            })
        },
    )
    .await;
    let body = if out.get("error").is_some() || status == 202 {
        out
    } else {
        json!({ "error": "submit_failed" })
    };
    (
        axum::http::StatusCode::from_u16(status)
            .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
        Json(body),
    )
}

#[derive(Debug, Default, serde::Deserialize)]
struct SseQuery {
    after_seq: Option<u64>,
}

async fn sse_events(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    Query(q): Query<SseQuery>,
    headers: axum::http::HeaderMap,
) -> axum::response::Response {
    let principal = principal_from(&state.authn, &headers);
    let subject = match authorize_ws(&run_id, &principal, &state.registry) {
        Ok(s) => s,
        Err(e) => {
            let status = axum::http::StatusCode::from_u16(e.status)
                .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
            return (status, Json(json!({ "error": e.message }))).into_response();
        }
    };

    if state.nats.is_none() {
        return (
            axum::http::StatusCode::OK,
            Json(json!({
                "ok": true,
                "content_type": "text/event-stream",
                "subject": subject,
                "note": "stream_pump_deferred_to_canary"
            })),
        )
            .into_response();
    }

    let hub = ensure_run_pump(&state, &run_id, &subject, None).await;
    // Attach cancel release if invoke already created the once-handle.
    let cancel_once = hub.release.lock().await.clone();
    let mut cancel_guard = cancel_once.map(SseCancelRelease::new);
    let after_seq = q.after_seq.unwrap_or(0);

    let meta = Event::default().event("subject").data(subject);
    let frames = stream::once(async move { Ok::<Event, Infallible>(meta) }).chain(
        stream::unfold(
            (hub, 0usize, false, cancel_guard.take(), after_seq),
            |(hub, idx, stop, mut cancel, after_seq)| async move {
                if stop {
                    return None;
                }
                let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                loop {
                    let next = {
                        let frames = hub.frames.lock().await;
                        let mut found = None;
                        let mut i = idx;
                        while i < frames.len() {
                            let data = frames[i].clone();
                            let parsed = serde_json::from_str::<Value>(&data).ok();
                            let seq = parsed
                                .as_ref()
                                .and_then(|v| v.get("seq"))
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            if seq > 0 && seq <= after_seq {
                                i += 1;
                                continue;
                            }
                            let terminal = parsed
                                .as_ref()
                                .map(is_terminal_ag_ui)
                                .unwrap_or_else(|| {
                                    data.contains("RUN_FINISHED") || data.contains("RUN_ERROR")
                                });
                            found = Some((data, terminal, i));
                            break;
                        }
                        found
                    };
                    if let Some((data, terminal, used_idx)) = next {
                        if terminal {
                            // 종료: disarm cancel Drop; pump already released (or will).
                            if let Some(mut g) = cancel.take() {
                                g.disarm();
                            }
                            hub_release_once(&hub).await;
                        }
                        let ev = Event::default().data(data);
                        return Some((
                            Ok::<Event, Infallible>(ev),
                            (hub, used_idx + 1, terminal, cancel, after_seq),
                        ));
                    }
                    if hub.done.load(Ordering::SeqCst) {
                        if let Some(mut g) = cancel.take() {
                            g.disarm();
                        }
                        hub_release_once(&hub).await;
                        return None;
                    }
                    if tokio::time::Instant::now() >= deadline {
                        // Timeout — treat like cancel: keep Drop armed if present.
                        return None;
                    }
                    tokio::select! {
                        _ = hub.notify.notified() => {}
                        _ = tokio::time::sleep(Duration::from_millis(200)) => {}
                    }
                }
            },
        ),
    );

    // Keep cancel_guard alive for the stream lifetime by moving into a wrapper stream.
    // `cancel` inside unfold Drop on client abort releases; if we still hold outer guard,
    // double-drop would double-spawn — so only unfold owns it.
    let _ = cancel_guard;

    Sse::new(frames)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response()
}

async fn ws_authorize(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> axum::response::Response {
    let principal = principal_from(&state.authn, &headers);
    let subject = match authorize_ws(&run_id, &principal, &state.registry) {
        Ok(s) => s,
        Err(e) => {
            let status = axum::http::StatusCode::from_u16(e.status)
                .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
            return (status, Json(json!({ "error": e.message }))).into_response();
        }
    };

    if state.nats.is_none() {
        return (
            axum::http::StatusCode::OK,
            Json(json!({
                "ok": true,
                "subject": subject,
                "protocol": "ag-ui",
                "control": format!("aura.control.{run_id}"),
                "note": "ws_upgrade_deferred_without_nats",
            })),
        )
            .into_response();
    }

    let hub = ensure_run_pump(&state, &run_id, &subject, None).await;
    let cancel_once = hub.release.lock().await.clone();
    let state_ws = state.clone();
    let run_id_ws = run_id.clone();
    let principal_ws = principal.clone();

    ws.on_upgrade(move |socket| {
        ws_session(socket, hub, state_ws, run_id_ws, principal_ws, cancel_once)
    })
}

async fn ws_session(
    mut socket: WebSocket,
    hub: Arc<RunHub>,
    state: Arc<AppState>,
    run_id: String,
    principal: Principal,
    cancel_once: Option<Arc<InflightReleaseOnce>>,
) {
    let mut cancel_guard = cancel_once.map(SseCancelRelease::new);
    let mut idx = 0usize;
    let mut stop = false;
    loop {
        tokio::select! {
            incoming = socket.recv() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(body) = serde_json::from_str::<Value>(&text) else {
                            let _ = socket
                                .send(Message::Text(
                                    json!({"error":"invalid_json"}).to_string().into(),
                                ))
                                .await;
                            continue;
                        };
                        let (status, out) = send_control(&state, &run_id, &principal, &body).await;
                        if status < 300 && out["control"]["type"] == "cancel" {
                            if let Some(mut g) = cancel_guard.take() {
                                g.disarm();
                            }
                            hub_release_once(&hub).await;
                        }
                        let _ = socket.send(Message::Text(out.to_string().into())).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            _ = hub.notify.notified(), if !stop => {
                let mut to_send = Vec::new();
                let mut terminal = false;
                {
                    let frames = hub.frames.lock().await;
                    while idx < frames.len() {
                        let data = frames[idx].clone();
                        idx += 1;
                        let term = serde_json::from_str::<Value>(&data)
                            .map(|v| is_terminal_ag_ui(&v))
                            .unwrap_or(false);
                        to_send.push(data);
                        if term {
                            terminal = true;
                            break;
                        }
                    }
                }
                for data in to_send {
                    if socket.send(Message::Text(data.into())).await.is_err() {
                        stop = true;
                        break;
                    }
                }
                if terminal {
                    if let Some(mut g) = cancel_guard.take() {
                        g.disarm();
                    }
                    hub_release_once(&hub).await;
                    stop = true;
                }
                if hub.done.load(Ordering::SeqCst) && idx >= hub.frames.lock().await.len() {
                    stop = true;
                }
            }
        }
        if stop {
            // Drain remaining frames once more.
            let frames = hub.frames.lock().await;
            while idx < frames.len() {
                let data = frames[idx].clone();
                idx += 1;
                let _ = socket.send(Message::Text(data.into())).await;
            }
            break;
        }
    }
    let _ = cancel_guard;
}

/// One uplink message (HTTP or WS). Events go to JetStream and wait for its ack; control is Core.
async fn send_control(
    state: &AppState,
    run_id: &str,
    principal: &Principal,
    body: &Value,
) -> (u16, Value) {
    handle_control_http(
        run_id,
        principal,
        &state.registry,
        body,
        |subject, message| {
            let (Some(nc), Some(js)) = (state.nats.as_ref(), state.js.as_ref()) else {
                return Err("nats_unavailable".into());
            };
            let bytes = Bytes::from(serde_json::to_vec(&message).unwrap_or_default());
            tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(async {
                    if subject.starts_with("aura.events.") {
                        js.publish(subject, bytes)
                            .await
                            .map_err(|e| format!("event_publish_failed:{e}"))?
                            .await
                            .map_err(|e| format!("event_publish_ack_failed:{e}"))?;
                        return Ok(());
                    }
                    nc.publish(subject, bytes)
                        .await
                        .map_err(|e| format!("control_publish_failed:{e}"))
                })
            })
        },
        Some(&state.limiter),
        state.signer.as_ref(),
    )
    .await
}

async fn control_uplink(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> (axum::http::StatusCode, Json<Value>) {
    let principal = principal_from(&state.authn, &headers);
    let (status, out) = send_control(&state, &run_id, &principal, &body).await;
    (
        axum::http::StatusCode::from_u16(status)
            .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
        Json(out),
    )
}

#[allow(dead_code)]
fn _task_subject() -> &'static str {
    TASK_AGENT_INVOKE
}
