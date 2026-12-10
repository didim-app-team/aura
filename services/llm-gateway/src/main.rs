//! aura-llm-gateway — HTTP surface. Providers from ConfigMap `providers.json` (lab=ollama).
//! Function clients stay at services/llm-gateway/clients/client.js · client.py.

use aura_llm_gateway::{
    budget_book_from_providers_json, chat_completions, load_providers_file, BillingStore,
    LlmRateLimiter, ProviderCatalog, ResponseCache, TenantBudgetBook, DEFAULT_BURST,
    DEFAULT_RATE_PER_SEC,
};
use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

struct AppState {
    billing: BillingStore,
    catalog: ProviderCatalog,
    rate: LlmRateLimiter,
    cache: ResponseCache,
    budget: TenantBudgetBook,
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
        cache: ResponseCache::with_default_ttl(now),
        budget,
    });

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/v1/chat/completions", post(chat))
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

async fn chat(
    State(st): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Json(body): Json<Value>,
) -> (axum::http::StatusCode, Json<Value>) {
    let tenant = headers
        .get("x-aura-tenant-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let pin = headers
        .get("x-aura-route-pin")
        .and_then(|v| v.to_str().ok());
    // ChatProvider::complete is sync (ureq); keep off the async runtime worker.
    let out = tokio::task::spawn_blocking({
        let tenant = tenant.to_string();
        let body = body.clone();
        let pin = pin.map(str::to_string);
        let st = st.clone();
        move || {
            chat_completions(
                &tenant,
                &body,
                pin.as_deref(),
                &st.catalog.tiers,
                &st.catalog.providers,
                &st.billing,
                Some(&st.rate),
                None,
                Some(&st.cache),
                Some(&st.budget),
            )
        }
    })
    .await
    .unwrap_or_else(|e| aura_llm_gateway::ChatResult {
        status: 500,
        body: json!({"error": format!("join:{e}")}),
    });
    (
        axum::http::StatusCode::from_u16(out.status)
            .unwrap_or(axum::http::StatusCode::INTERNAL_SERVER_ERROR),
        Json(out.body),
    )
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
