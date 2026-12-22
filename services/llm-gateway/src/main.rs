//! aura-llm-gateway — HTTP surface. Providers from ConfigMap `providers.json` (lab=ollama).
//! Function clients stay at services/llm-gateway/clients/client.js · client.py.

use aura_llm_gateway::{
    budget_book_from_providers_json, chat_completions, chat_completions_stream,
    embedding_provider_from_json, embeddings, load_providers_file, BillingStore, ChatResult, CircuitBreaker, EmbeddingProvider, LlmRateLimiter, ProviderCatalog,
    ResponseCache, TenantBudgetBook, DEFAULT_BURST, DEFAULT_CIRCUIT_COOLDOWN_MS, DEFAULT_CIRCUIT_FAILURES,
    DEFAULT_RATE_PER_SEC,
};
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

struct AppState {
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
}

#[tokio::main]
async fn main() {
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
    let budget = budget_book_from_providers_json(&providers_raw, now.clone());

    let state = Arc::new(AppState {
        billing: BillingStore::default(),
        catalog,
        rate: LlmRateLimiter::new(DEFAULT_RATE_PER_SEC, DEFAULT_BURST, now.clone()),
        embeddings: embedding_provider_from_json(&providers_raw),
        embeddings_rate: LlmRateLimiter::new(DEFAULT_RATE_PER_SEC, DEFAULT_BURST, now.clone()),
        circuit: CircuitBreaker::new(DEFAULT_CIRCUIT_FAILURES, DEFAULT_CIRCUIT_COOLDOWN_MS, now.clone()),
        cache: ResponseCache::with_default_ttl(now),
        budget,
    });

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/chat/completions", post(chat))
        .route("/v1/embeddings", post(embed))
        .route("/v1/billing/usage", get(usage))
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
    Json(body): Json<Value>,
) -> Response {
    let tenant = headers.get("x-aura-tenant-id").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let out = tokio::task::spawn_blocking(move || {
        embeddings(&tenant, &body, st.embeddings.as_ref(), &st.billing, &st.embeddings_rate, &st.budget)
    })
    .await
    .unwrap_or_else(join_error);
    json_response(out)
}

async fn chat(
    State(st): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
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
    if body.get("stream").and_then(Value::as_bool) == Some(true) {
        return chat_stream(st, tenant, pin, body).await;
    }
    // ChatProvider::complete is sync (ureq); keep off the async runtime worker.
    let out = tokio::task::spawn_blocking(move || {
        chat_completions(
            &tenant,
            &body,
            pin.as_deref(),
            &st.catalog.tiers,
            &st.catalog.providers,
            &st.billing,
            Some(&st.rate),
            Some(&st.circuit),
            Some(&st.cache),
            Some(&st.budget),
        )
    })
    .await
    .unwrap_or_else(join_error);
    json_response(out)
}

enum StreamMsg {
    Delta(String),
    Done(ChatResult),
}

/// `stream: true` → SSE: `chat.completion.chunk` deltas, then the final `chat.completion` body
/// (tool_calls · usage · aura), then `[DONE]`. When nothing streamed before the result
/// (error · cache hit · tool-call-only reply) the reply is the same plain JSON as non-stream.
async fn chat_stream(st: Arc<AppState>, tenant: String, pin: Option<String>, body: Value) -> Response {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<StreamMsg>();
    tokio::task::spawn_blocking(move || {
        let delta_tx = tx.clone();
        let out = chat_completions_stream(
            &tenant,
            &body,
            pin.as_deref(),
            &st.catalog.tiers,
            &st.catalog.providers,
            &st.billing,
            Some(&st.rate),
            Some(&st.circuit),
            Some(&st.cache),
            Some(&st.budget),
            &mut |d: &str| {
                let _ = delta_tx.send(StreamMsg::Delta(d.to_string()));
            },
        );
        let _ = tx.send(StreamMsg::Done(out));
    });
    let first = match rx.recv().await {
        Some(StreamMsg::Done(out)) => return json_response(out),
        Some(StreamMsg::Delta(d)) => d,
        None => return json_response(join_error("stream_worker_gone")),
    };
    let head = futures_util::stream::once(async move { Ok::<_, std::convert::Infallible>(delta_event(&first)) });
    let rest = futures_util::stream::unfold(Some(rx), |rx| async move {
        let mut rx = rx?;
        match rx.recv().await {
            Some(StreamMsg::Delta(d)) => Some((Ok(delta_event(&d)), Some(rx))),
            Some(StreamMsg::Done(out)) => {
                let mut final_body = out.body;
                if out.status != 200 {
                    final_body["status"] = json!(out.status);
                }
                Some((Ok(format!("data: {final_body}\n\ndata: [DONE]\n\n")), None))
            }
            None => None,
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

fn join_error(e: impl std::fmt::Display) -> ChatResult {
    ChatResult {
        status: 500,
        body: json!({"error": format!("join:{e}")}),
    }
}

fn json_response(out: ChatResult) -> Response {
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
