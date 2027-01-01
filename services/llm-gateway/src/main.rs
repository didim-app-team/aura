//! aura-llm-gateway — HTTP surface. Providers from ConfigMap `providers.json` (lab=ollama).
//! Function clients stay at services/llm-gateway/clients/client.js · client.py.

use aura_llm_gateway::telemetry::{engine_targets, llm_span, EngineBook, RequestCtx, Timing};
use aura_llm_gateway::{
    budget_book_from_providers_json, chat_completions_in_place, chat_completions_stream_in_place,
    chat_max_bytes, embedding_provider_from_json, embeddings, hop, init_guardrail,
    load_providers_file, BillingStore, BodyReader, ChatResult, CircuitBreaker, EmbeddingProvider,
    LlmRateLimiter, ProviderCatalog, Request, ResponseCache, TenantBudgetBook, DEFAULT_BURST,
    DEFAULT_CIRCUIT_COOLDOWN_MS, DEFAULT_CIRCUIT_FAILURES, DEFAULT_RATE_PER_SEC,
    MAX_EMBEDDINGS_BYTES,
};
use aura_otel::trace::Exporter;
use axum::body::Body;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

struct AppState {
    bodies: BodyReader,
    chat_max: usize,
    billing: BillingStore,
    catalog: ProviderCatalog,
    rate: LlmRateLimiter,
    /// Chat providers only, shared by stream and non-stream calls. Per process.
    circuit: CircuitBreaker,
    cache: ResponseCache,
    budget: TenantBudgetBook,
    embeddings: Option<EmbeddingProvider>,
    /// Own bucket: indexing memory must not use up the tenant's chat rate.
    embeddings_rate: LlmRateLimiter,
    /// Set once NATS is reachable; until then (or without NATS_URL) no spans are sent.
    spans: OnceLock<Exporter>,
    engines: EngineBook,
    nopsy_base: Option<String>,
}

#[tokio::main]
async fn main() {
    aura_log::init();
    let path = std::env::var("AURA_LLM_PROVIDERS_FILE")
        .unwrap_or_else(|_| "/etc/aura/llm-providers/providers.json".into());
    let catalog = load_providers_file(&path);
    tracing::info!(
        providers = catalog.providers.len(),
        tiers = catalog.tiers.len(),
        path = %path,
        "llm providers loaded"
    );

    let now = Arc::new(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    });

    let providers_raw = std::fs::read_to_string(&path).unwrap_or_default();
    if let Err(e) = init_guardrail(&providers_raw) {
        tracing::error!("guardrail_ml failed to start: {e}");
        std::process::exit(1);
    }
    let budget = budget_book_from_providers_json(&providers_raw, now.clone());

    let state = Arc::new(AppState {
        bodies: BodyReader::default(),
        chat_max: chat_max_bytes(&providers_raw),
        billing: BillingStore::default(),
        catalog,
        rate: LlmRateLimiter::new(DEFAULT_RATE_PER_SEC, DEFAULT_BURST, now.clone()),
        embeddings: embedding_provider_from_json(&providers_raw),
        embeddings_rate: LlmRateLimiter::new(DEFAULT_RATE_PER_SEC, DEFAULT_BURST, now.clone()),
        circuit: CircuitBreaker::new(
            DEFAULT_CIRCUIT_FAILURES,
            DEFAULT_CIRCUIT_COOLDOWN_MS,
            now.clone(),
        ),
        cache: llm_cache(now).await,
        budget,
        spans: OnceLock::new(),
        engines: EngineBook::default(),
        nopsy_base: hop::nopsy_base_from_json(&providers_raw),
    });
    let poll_ms: u64 = std::env::var("AURA_LLM_ENGINE_METRICS_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(1000);
    state.engines.start(
        engine_targets(&providers_raw),
        Duration::from_millis(poll_ms),
    );
    if let Ok(url) = std::env::var("NATS_URL") {
        let st = state.clone();
        tokio::spawn(async move {
            loop {
                match aura_nats::connect_from_env(&url).await {
                    Ok(nc) => {
                        let _ = st.spans.set(Exporter::spawn(
                            nc,
                            "aura-llm-gateway",
                            1024,
                            Duration::from_secs(1),
                        ));
                        return;
                    }
                    Err(e) => {
                        tracing::warn!("span export: nats connect failed: {e}");
                        tokio::time::sleep(Duration::from_secs(5)).await;
                    }
                }
            }
        });
    }

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/chat/completions", post(chat))
        .route("/v1/embeddings", post(embed))
        .route("/v1/billing/usage", get(usage))
        .route("/v1/models", get(models))
        .with_state(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    tracing::info!("aura-llm-gateway listening on {addr}");
    axum::serve(listener, app).await.unwrap();
}

async fn embed(
    State(st): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    body: Body,
) -> Response {
    let tenant = headers
        .get("x-aura-tenant-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let req = match st.bodies.read(&headers, body, MAX_EMBEDDINGS_BYTES).await {
        Ok(r) => r,
        Err(refused) => return json_response(refused),
    };
    let out = tokio::task::spawn_blocking(move || {
        embeddings(
            &tenant,
            &req.body,
            st.embeddings.as_ref(),
            &st.billing,
            &st.embeddings_rate,
            &st.budget,
        )
    })
    .await
    .unwrap_or_else(join_error);
    json_response(out)
}

async fn chat(
    State(st): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    body: Body,
) -> Response {
    let tenant = headers
        .get("x-aura-tenant-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let pin = headers
        .get("x-aura-route-pin")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let ctx = RequestCtx::from_headers(&headers);
    let req = match st.bodies.read(&headers, body, st.chat_max).await {
        Ok(r) => r,
        Err(refused) => return json_response(refused),
    };
    if req.body.get("stream").and_then(Value::as_bool) == Some(true) {
        return chat_stream(st, tenant, pin, req, ctx).await;
    }
    let timing = Timing::new();
    let st2 = st.clone();
    // ChatProvider::complete is sync (ureq); keep off the async runtime worker.
    let (out, span_body) = tokio::task::spawn_blocking(move || {
        let mut req = Request::into_owned(req);
        let out = chat_completions_in_place(
            &tenant,
            &mut req.body,
            pin.as_deref(),
            &st.catalog.tiers,
            &st.catalog.providers,
            &st.billing,
            Some(&st.rate),
            Some(&st.circuit),
            Some(&st.cache),
            Some(&st.budget),
        );
        (out, req.body)
    })
    .await
    .unwrap_or_else(|e| (join_error(e), json!({})));
    record_span(&st2, &ctx, &span_body, &out, timing);
    json_response(out)
}

fn record_span(st: &AppState, ctx: &RequestCtx, req: &Value, out: &ChatResult, mut timing: Timing) {
    let Some(ex) = st.spans.get() else { return };
    timing.end = Instant::now();
    let engine = out.body["aura"]["provider"]
        .as_str()
        .and_then(|p| st.engines.get(p));
    ex.record(llm_span(
        ctx,
        req,
        out.status,
        &out.body,
        &timing,
        engine.as_ref(),
    ));
}

enum StreamMsg {
    Delta(String),
    Done(ChatResult, Timing, Value),
}

/// `stream: true` → SSE: `chat.completion.chunk` deltas, then the final `chat.completion` body
/// (tool_calls · usage · aura), then `[DONE]`. When nothing streamed before the result
/// (error · cache hit · tool-call-only reply) the reply is the same plain JSON as non-stream.
async fn chat_stream(
    st: Arc<AppState>,
    tenant: String,
    pin: Option<String>,
    req: Arc<Request>,
    ctx: RequestCtx,
) -> Response {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<StreamMsg>();
    let st_span = st.clone();
    tokio::task::spawn_blocking(move || {
        let delta_tx = tx.clone();
        let mut timing = Timing::new();
        let mut req = Request::into_owned(req);
        let out = chat_completions_stream_in_place(
            &tenant,
            &mut req.body,
            pin.as_deref(),
            &st.catalog.tiers,
            &st.catalog.providers,
            &st.billing,
            Some(&st.rate),
            Some(&st.circuit),
            Some(&st.cache),
            Some(&st.budget),
            &mut |d: &str| {
                timing.delta();
                let _ = delta_tx.send(StreamMsg::Delta(d.to_string()));
            },
            // The receiver goes away with the caller's connection.
            &|| tx.is_closed(),
        );
        let _ = tx.send(StreamMsg::Done(out, timing, req.body));
    });
    let first = match rx.recv().await {
        Some(StreamMsg::Done(out, timing, span_body)) => {
            record_span(&st_span, &ctx, &span_body, &out, timing);
            return json_response(out);
        }
        Some(StreamMsg::Delta(d)) => d,
        None => return json_response(join_error("stream_worker_gone")),
    };
    let head = futures_util::stream::once(async move {
        Ok::<_, std::convert::Infallible>(delta_event(&first))
    });
    let span_ctx = Arc::new((st_span, ctx));
    let rest = futures_util::stream::unfold(Some(rx), move |rx| {
        let span_ctx = span_ctx.clone();
        async move {
            let mut rx = rx?;
            match rx.recv().await {
                Some(StreamMsg::Delta(d)) => Some((Ok(delta_event(&d)), Some(rx))),
                Some(StreamMsg::Done(out, timing, span_body)) => {
                    let (st_span, ctx) = &*span_ctx;
                    record_span(st_span, ctx, &span_body, &out, timing);
                    let mut final_body = out.body;
                    if out.status != 200 {
                        tracing::error!(
                            status = out.status,
                            "answer failed: {}",
                            final_body["error"]
                        );
                        final_body["status"] = json!(out.status);
                    }
                    Some((Ok(format!("data: {final_body}\n\ndata: [DONE]\n\n")), None))
                }
                None => None,
            }
        }
    });
    let stream = futures_util::StreamExt::chain(head, rest);
    (
        [
            (axum::http::header::CONTENT_TYPE, "text/event-stream"),
            (axum::http::header::CACHE_CONTROL, "no-cache"),
        ],
        axum::body::Body::from_stream(stream),
    )
        .into_response()
}

fn delta_event(text: &str) -> String {
    let chunk = json!({
        "object": "chat.completion.chunk",
        "choices": [{"index": 0, "delta": {"content": text}}],
    });
    format!("data: {chunk}\n\n")
}

async fn llm_cache(now: Arc<dyn Fn() -> u64 + Send + Sync>) -> ResponseCache {
    let Ok(url) = std::env::var("AURA_LLM_CACHE_VALKEY_URL") else {
        return ResponseCache::with_default_ttl(now);
    };
    if url.is_empty() {
        return ResponseCache::with_default_ttl(now);
    }
    match nopsy_cache::store::ValkeyCache::connect(&url).await {
        Ok(store) => ResponseCache::with_valkey(
            aura_llm_gateway::DEFAULT_CACHE_TTL_SECS,
            now,
            Arc::new(store),
            tokio::runtime::Handle::current(),
        ),
        Err(_) => {
            tracing::warn!("valkey cache unavailable; using memory L1");
            ResponseCache::with_default_ttl(now)
        }
    }
}

fn join_error(e: impl std::fmt::Display) -> ChatResult {
    ChatResult {
        status: 500,
        body: json!({"error": format!("join:{e}")}),
    }
}

async fn models(State(st): State<Arc<AppState>>, headers: axum::http::HeaderMap) -> Response {
    let tenant = headers
        .get("x-aura-tenant-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let Some(base) = st.nopsy_base.as_deref() else {
        return json_response(ChatResult {
            status: 404,
            body: json!({"error":"models_not_configured"}),
        });
    };
    let Some(token) = hop::keys().token(tenant) else {
        return json_response(ChatResult {
            status: 403,
            body: json!({"error": hop::KEY_MISSING}),
        });
    };
    match hop::nopsy_models(base, &token) {
        Ok(body) => json_response(ChatResult { status: 200, body }),
        Err((status, code)) => json_response(ChatResult {
            status,
            body: json!({"error": code}),
        }),
    }
}

fn json_response(out: ChatResult) -> Response {
    if out.status >= 500 || out.status == 413 {
        tracing::error!(status = out.status, "request failed: {}", out.body["error"]);
    }
    (
        axum::http::StatusCode::from_u16(out.status)
            .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
        Json(out.body),
    )
        .into_response()
}

async fn usage(
    State(st): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
) -> (axum::http::StatusCode, Json<Value>) {
    let tenant = headers
        .get("x-aura-tenant-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if tenant.is_empty() {
        return (
            axum::http::StatusCode::BAD_REQUEST,
            Json(json!({"error":"tenant_id_required"})),
        );
    }
    (axum::http::StatusCode::OK, Json(st.billing.usage(tenant)))
}
