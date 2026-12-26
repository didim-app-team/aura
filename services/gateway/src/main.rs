//! aura-gateway — HTTP surface with JetStream publish + Core SSE pump.

use aura_gateway::{
    authorize_ws, build_resolve_request, event_release_target, handle_control_http, handle_quota_rpc,
    handle_submit_http_with_runtime, is_terminal_ag_ui, is_terminal_invoke_event,
    release_inflight_from_event, review_eval_job_token, runtime_stamp_from_resolve, eval_job_allowed,
    ApprovalSigner, Authn, InflightReleaseOnce, JetStreamKv, Limits, Principal, RunHubs, RunRegistry,
    RunSpans, RunTimes, SseCancelRelease, TenantRateLimiter, EVAL_JOB_TOKEN_HEADER, EVAL_PRINCIPAL_ID,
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
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

struct AppState {
    authn: Authn,
    /// `None` = no key: tool approvals cannot be granted, only rejected.
    signer: Option<ApprovalSigner>,
    registry: Arc<RunRegistry>,
    limiter: TenantRateLimiter,
    nats: async_nats::Client,
    js: jetstream::Context,
    hubs: RunHubs,
    run_spans: Arc<RunSpans>,
}

#[tokio::main]
async fn main() {
    aura_log::init();
    let authn = authn_from_env();
    let now = Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    });

    let nats_url = std::env::var("NATS_URL").unwrap_or_else(|_| "nats://127.0.0.1:4222".into());
    let nats = nats_client(&nats_url).await;
    let js = jetstream::new(nats.clone());
    let registry = Arc::new(RunRegistry::new());
    let mut times = RunTimes::default();
    if let Some(secs) = std::env::var("AURA_RUN_KEEP_SECS").ok().and_then(|s| s.parse().ok()) {
        times.keep = Duration::from_secs(secs);
    }

    let signer = signer_from_env();
    let state = Arc::new(AppState {
        authn,
        registry: registry.clone(),
        limiter: TenantRateLimiter::new(JetStreamKv::new(Some(js.clone())), Limits::default(), now),
        nats: nats.clone(),
        hubs: RunHubs::new(registry, times).with_eval_approve(nats.clone(), js.clone(), signer_from_env()),
        js,
        signer,
        run_spans: Arc::new(RunSpans::new(4096, Duration::from_secs(3600))),
    });

    let spans = Exporter::spawn(nats.clone(), "aura-gateway", 1024, Duration::from_secs(1));
    spawn_done_error_release(nats, state.limiter.clone(), state.run_spans.clone(), spans);

    let app = Router::new()
        // Liveness: a lost NATS connection comes back by itself, a restart would only drop the runs.
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(readyz))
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

/// Returns at once and keeps connecting for as long as it takes, also after a later outage. Only a setup
/// that can never work (URL, TLS files) stops the start.
async fn nats_client(url: &str) -> async_nats::Client {
    let options = aura_nats::connect_options_from_env().map_err(|e| e.to_string());
    let client = match options {
        Ok(o) => o.retry_on_initial_connect().connect(url).await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    client.unwrap_or_else(|e| {
        tracing::error!("NATS setup: {e}");
        std::process::exit(1);
    })
}

fn connected(nats: &async_nats::Client) -> bool {
    nats.connection_state() == async_nats::connection::State::Connected
}

async fn readyz(State(state): State<Arc<AppState>>) -> (axum::http::StatusCode, &'static str) {
    if connected(&state.nats) {
        (axum::http::StatusCode::OK, "ok")
    } else {
        (axum::http::StatusCode::SERVICE_UNAVAILABLE, "nats_unavailable")
    }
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

/// `aura-eval` is a Job identity, not a person. HMAC or lab headers alone are not enough.
async fn require_eval_job(principal: &Principal, headers: &axum::http::HeaderMap) -> Result<(), aura_gateway::GatewayError> {
    if principal.id != EVAL_PRINCIPAL_ID {
        return Ok(());
    }
    let token = headers
        .get(EVAL_JOB_TOKEN_HEADER)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let username = review_eval_job_token(token).await?;
    eval_job_allowed(&principal.id, Some(&username))
}

fn eval_job_denied(err: aura_gateway::GatewayError) -> (axum::http::StatusCode, Json<Value>) {
    (
        axum::http::StatusCode::from_u16(err.status).unwrap_or(axum::http::StatusCode::UNAUTHORIZED),
        Json(json!({ "error": err.message })),
    )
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
    if let Err(e) = require_eval_job(&principal, &headers).await {
        return eval_job_denied(e);
    }
    let agent = body.get("agent").and_then(|v| v.as_str()).unwrap_or("");
    let version = body.get("version").and_then(|v| v.as_str()).unwrap_or("");

    if !connected(&state.nats) {
        let body = json!({ "error": "nats_unavailable", "retry_after_ms": 1000 });
        return (axum::http::StatusCode::SERVICE_UNAVAILABLE, Json(body));
    }
    let resolved = if agent.is_empty() || version.is_empty() {
        None
    } else {
        match resolve_runtime_stamp(&state.nats, &principal, agent, version).await {
            Ok(r) => Some(r),
            Err((status, err)) => {
                if status >= 500 {
                    tracing::error!(agent, version, status, "invoke failed: {}", err["error"]);
                }
                return (
                    axum::http::StatusCode::from_u16(status)
                        .unwrap_or(axum::http::StatusCode::BAD_GATEWAY),
                    Json(err),
                );
            }
        }
    };

    let (nats, js, hubs) = (state.nats.clone(), state.js.clone(), state.hubs.clone());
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
            let run_id = task
                .get("run_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let once = InflightReleaseOnce::new(
                limiter_for_release.clone(),
                tenant_for_release.clone(),
                run_id.clone(),
            );
            tokio::task::block_in_place(|| {
                tokio::runtime::Handle::current().block_on(hubs.start(&nats, &run_id, once))
            })?;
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
            .inspect_err(|_| hubs.discard(&run_id))
        },
    )
    .await;
    if status >= 500 {
        tracing::error!(agent, version, status, "invoke failed: {}", out["error"]);
    }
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
    if let Err(e) = require_eval_job(&principal, &headers).await {
        let status = axum::http::StatusCode::from_u16(e.status).unwrap_or(axum::http::StatusCode::UNAUTHORIZED);
        return (status, Json(json!({ "error": e.message }))).into_response();
    }
    let subject = match authorize_ws(&run_id, &principal, &state.registry) {
        Ok(s) => s,
        Err(e) => {
            let status = axum::http::StatusCode::from_u16(e.status)
                .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
            return (status, Json(json!({ "error": e.message }))).into_response();
        }
    };

    let Some(hub) = state.hubs.get(&run_id) else {
        return run_not_found();
    };
    let mut cancel_guard = Some(SseCancelRelease::new(hub.release.clone()));
    let after_seq = q.after_seq.unwrap_or(0);

    let meta = Event::default().event("subject").data(subject);
    let frames = stream::once(async move { Ok::<Event, Infallible>(meta) }).chain(
        stream::unfold(
            (hub, 0usize, false, cancel_guard.take(), after_seq),
            |(hub, mut idx, stop, mut cancel, after_seq)| async move {
                if stop {
                    return None;
                }
                let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                loop {
                    // Before the frames: whatever comes after a "not done" here is seen next time.
                    let done = hub.is_done();
                    let next = {
                        let frames = hub.frames().await;
                        let mut found = None;
                        while idx < frames.len() {
                            let data = frames[idx].clone();
                            idx += 1;
                            let parsed = serde_json::from_str::<Value>(&data).ok();
                            let seq = parsed
                                .as_ref()
                                .and_then(|v| v.get("seq"))
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0);
                            if seq > 0 && seq <= after_seq {
                                continue;
                            }
                            let terminal = parsed
                                .as_ref()
                                .map(is_terminal_ag_ui)
                                .unwrap_or_else(|| {
                                    data.contains("RUN_FINISHED") || data.contains("RUN_ERROR")
                                });
                            found = Some((data, terminal));
                            break;
                        }
                        found
                    };
                    if let Some((data, terminal)) = next {
                        if terminal {
                            // 종료: disarm cancel Drop; pump already released (or will).
                            if let Some(mut g) = cancel.take() {
                                g.disarm();
                            }
                            hub.release.release_once().await;
                        }
                        let ev = Event::default().data(data);
                        return Some((
                            Ok::<Event, Infallible>(ev),
                            (hub, idx, terminal, cancel, after_seq),
                        ));
                    }
                    if done {
                        if let Some(mut g) = cancel.take() {
                            g.disarm();
                        }
                        hub.release.release_once().await;
                        return None;
                    }
                    if tokio::time::Instant::now() >= deadline {
                        // Timeout — treat like cancel: keep Drop armed if present.
                        return None;
                    }
                    let _ = tokio::time::timeout_at(deadline, hub.wait_for(idx)).await;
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

/// The run finished long enough ago to be removed (`RunTimes::keep`) while this request came in.
fn run_not_found() -> axum::response::Response {
    (axum::http::StatusCode::NOT_FOUND, Json(json!({ "error": "run_not_found" }))).into_response()
}

async fn ws_authorize(
    State(state): State<Arc<AppState>>,
    Path(run_id): Path<String>,
    headers: axum::http::HeaderMap,
    ws: WebSocketUpgrade,
) -> axum::response::Response {
    let principal = principal_from(&state.authn, &headers);
    if let Err(e) = require_eval_job(&principal, &headers).await {
        let status = axum::http::StatusCode::from_u16(e.status).unwrap_or(axum::http::StatusCode::UNAUTHORIZED);
        return (status, Json(json!({ "error": e.message }))).into_response();
    }
    if let Err(e) = authorize_ws(&run_id, &principal, &state.registry) {
        let status = axum::http::StatusCode::from_u16(e.status)
            .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR);
        return (status, Json(json!({ "error": e.message }))).into_response();
    }
    let Some(hub) = state.hubs.get(&run_id) else {
        return run_not_found();
    };
    let state_ws = state.clone();
    let run_id_ws = run_id.clone();
    let principal_ws = principal.clone();

    ws.on_upgrade(move |socket| {
        ws_session(socket, hub, state_ws, run_id_ws, principal_ws)
    })
}

async fn ws_session(
    mut socket: WebSocket,
    hub: Arc<aura_gateway::RunHub>,
    state: Arc<AppState>,
    run_id: String,
    principal: Principal,
) {
    let mut cancel_guard = Some(SseCancelRelease::new(hub.release.clone()));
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
                            hub.release.release_once().await;
                        }
                        let _ = socket.send(Message::Text(out.to_string().into())).await;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => {}
                    Some(Err(_)) => break,
                }
            }
            _ = hub.wait_for(idx), if !stop => {
                let mut to_send = Vec::new();
                let mut terminal = false;
                {
                    let frames = hub.frames().await;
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
                    hub.release.release_once().await;
                    stop = true;
                }
                if hub.is_done() && idx >= hub.frames().await.len() {
                    stop = true;
                }
            }
        }
        if stop {
            // Drain remaining frames once more.
            let frames = hub.frames().await;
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
            let (nc, js) = (&state.nats, &state.js);
            if !connected(nc) {
                return Err("nats_unavailable".into());
            }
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
    if let Err(e) = require_eval_job(&principal, &headers).await {
        return eval_job_denied(e);
    }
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
