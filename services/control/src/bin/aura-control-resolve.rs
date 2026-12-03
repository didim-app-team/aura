//! aura-control-resolve — HTTP RPC for rpc-bridge.
//! Live: Pooler DSN (`AURA_DATABASE_*`) → sqlx + `pooler_select` SQL.
//! Lab fallback: no password → StubPooler / `AURA_RESOLVE_STUB_*`.

use aura_control::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_control::sqlx_pooler::{connect_pool, resolve_with_sqlx_pool};
use aura_control::{resolve_with_pooler, StubPooler};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::PgPool;
use std::net::SocketAddr;
use std::sync::Arc;

#[derive(Clone)]
struct AppState {
    pool: Option<Arc<PgPool>>,
}

#[tokio::main]
async fn main() {
    let pool = match pooler_dsn_from_env() {
        Ok(None) => {
            eprintln!("aura-control-resolve: no AURA_DATABASE_PASSWORD — StubPooler lab mode");
            None
        }
        Ok(Some(dsn)) => {
            let url = database_url(&dsn);
            match connect_pool(&url).await {
                Ok(p) => {
                    eprintln!(
                        "aura-control-resolve: sqlx Pooler DSN host={}",
                        dsn.host
                    );
                    Some(Arc::new(p))
                }
                Err(e) => {
                    eprintln!("aura-control-resolve: sqlx connect failed: {e}");
                    std::process::exit(1);
                }
            }
        }
        Err(e) => {
            eprintln!("aura-control-resolve: DSN error: {e}");
            std::process::exit(1);
        }
    };

    let state = AppState { pool };
    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/readyz", get(|| async { "ok" }))
        .route("/", post(rpc))
        .route("/rpc", post(rpc))
        .with_state(state);

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    eprintln!("aura-control-resolve listening on {addr}");
    axum::serve(listener, app).await.expect("serve");
}

async fn rpc(State(state): State<AppState>, body: Bytes) -> (StatusCode, Json<Value>) {
    let req: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "type": "control.resolve.error",
                    "ok": false,
                    "error": "invalid_json",
                    "detail": e.to_string(),
                    "subject": "aura.rpc.control.resolve"
                })),
            );
        }
    };

    let result = if let Some(pool) = state.pool.as_ref() {
        resolve_with_sqlx_pool(pool.as_ref(), &req)
            .await
            .map_err(|e| e.to_string())
    } else {
        let pooler = stub_pooler_from_env();
        resolve_with_pooler(&req, &pooler)
    };

    match result {
        Ok(out) => {
            let ok = out.get("type").and_then(|t| t.as_str()) == Some("control.resolve.done");
            let mut body = out;
            if let Some(obj) = body.as_object_mut() {
                obj.insert("ok".into(), json!(ok));
            }
            let status = if ok {
                StatusCode::OK
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(body))
        }
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "type": "control.resolve.error",
                "ok": false,
                "error": e,
                "subject": "aura.rpc.control.resolve"
            })),
        ),
    }
}

fn stub_pooler_from_env() -> StubPooler {
    if let Ok(raw) = std::env::var("AURA_RESOLVE_STUB_SOURCES") {
        match serde_json::from_str::<Value>(&raw) {
            Ok(Value::Array(items)) => StubPooler::with_sources(items),
            Ok(one) => StubPooler::with_source(one),
            Err(_) => StubPooler::empty(),
        }
    } else if let Ok(raw) = std::env::var("AURA_RESOLVE_STUB_SOURCE") {
        match serde_json::from_str::<Value>(&raw) {
            Ok(src) => StubPooler::with_source(src),
            Err(_) => StubPooler::empty(),
        }
    } else {
        StubPooler::empty()
    }
}
