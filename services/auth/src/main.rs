//! aura-auth HTTP — local login + admin user upsert (chat-authn-edge.md).

use aura_auth::{
    hash_password_with_cost, login, login_with_credential, pg_store, upsert_user, AuthError,
    Credential, CredentialStatus, LoginRequest, MemoryStore, UpsertUserRequest, BCRYPT_COST,
};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde_json::{json, Value};
use sqlx::PgPool;
use std::env;
use std::net::SocketAddr;
use std::sync::Arc;

#[derive(Clone)]
enum StoreKind {
    Memory(Arc<MemoryStore>),
    Postgres(PgPool),
}

#[derive(Clone)]
struct AppState {
    store: StoreKind,
    hmac_secret: String,
    admin_bearer: String,
    ttl_secs: i64,
    bcrypt_cost: u32,
}

#[tokio::main]
async fn main() {
    let hmac_secret =
        env::var("AURA_HMAC_SECRET").unwrap_or_else(|_| "aura-dev-hmac-change-me".into());
    let admin_bearer = env::var("AURA_ADMIN_BEARER").unwrap_or_else(|_| "ops-dev-token".into());
    let ttl_secs: i64 = env::var("AURA_AUTH_TTL_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3600);
    let store_kind = env::var("AURA_AUTH_STORE").unwrap_or_else(|_| "memory".into());
    let store = if store_kind.eq_ignore_ascii_case("postgres") {
        let dsn = pooler_dsn_from_env().expect("postgres store requires Pooler DSN env");
        let pool = pg_store::connect(&dsn)
            .await
            .expect("pg connect");
        StoreKind::Postgres(pool)
    } else {
        StoreKind::Memory(Arc::new(MemoryStore::new()))
    };

    let state = AppState {
        store,
        hmac_secret,
        admin_bearer,
        ttl_secs,
        bcrypt_cost: BCRYPT_COST,
    };

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/auth/login", post(handle_login))
        .route("/auth/users", put(handle_upsert))
        .with_state(state);

    let port: u16 = env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(8080);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr).await.expect("bind");
    tracing::info!("aura-auth listening on {addr}");
    axum::serve(listener, app).await.expect("serve");
}

fn pooler_dsn_from_env() -> Result<String, String> {
    let host = env::var("AURA_DATABASE_HOST")
        .unwrap_or_else(|_| "aura-pg-pooler.aura.svc.cluster.local".into());
    if !host.contains("aura-pg-pooler") {
        return Err(format!("AURA_DATABASE_HOST must be aura-pg-pooler (got {host})"));
    }
    let port = env::var("AURA_DATABASE_PORT").unwrap_or_else(|_| "5432".into());
    let db = env::var("AURA_DATABASE_NAME").unwrap_or_else(|_| "aura".into());
    let user = env::var("AURA_DATABASE_USER").unwrap_or_else(|_| "aura".into());
    let password = env::var("AURA_DATABASE_PASSWORD")
        .or_else(|_| env::var("PGPASSWORD"))
        .map_err(|_| "AURA_DATABASE_PASSWORD required".to_string())?;
    Ok(format!(
        "postgres://{user}:{password}@{host}:{port}/{db}?sslmode=prefer"
    ))
}

fn auth_status(err: &AuthError) -> StatusCode {
    match err {
        AuthError::InvalidCredentials | AuthError::EmptyField(_) => StatusCode::UNAUTHORIZED,
        AuthError::Disabled => StatusCode::FORBIDDEN,
        AuthError::HashFailed | AuthError::TokenFailed | AuthError::Store(_) => {
            StatusCode::INTERNAL_SERVER_ERROR
        }
    }
}

fn err_json(err: &AuthError) -> Value {
    json!({ "error": err.to_string() })
}

async fn handle_login(
    State(state): State<AppState>,
    Json(req): Json<LoginRequest>,
) -> (StatusCode, Json<Value>) {
    match &state.store {
        StoreKind::Memory(store) => match login(store.as_ref(), &state.hmac_secret, &req, state.ttl_secs)
        {
            Ok(resp) => (StatusCode::OK, Json(json!(resp))),
            Err(e) => (auth_status(&e), Json(err_json(&e))),
        },
        StoreKind::Postgres(pool) => {
            let tenant = req.tenant_id.trim();
            let user = req.username.trim();
            if tenant.is_empty() || user.is_empty() || req.password.is_empty() {
                let e = AuthError::EmptyField("tenant_id|username|password");
                return (auth_status(&e), Json(err_json(&e)));
            }
            match pg_store::get(pool, tenant, user).await {
                Ok(None) => {
                    let e = AuthError::InvalidCredentials;
                    (auth_status(&e), Json(err_json(&e)))
                }
                Ok(Some(cred)) => {
                    match login_with_credential(
                        &state.hmac_secret,
                        tenant,
                        &req.password,
                        &cred,
                        state.ttl_secs,
                    ) {
                        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
                        Err(e) => (auth_status(&e), Json(err_json(&e))),
                    }
                }
                Err(e) => (auth_status(&e), Json(err_json(&e))),
            }
        }
    }
}

fn admin_ok(headers: &HeaderMap, expected: &str) -> bool {
    let Some(raw) = headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .unwrap_or(raw);
    token == expected
}

async fn handle_upsert(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpsertUserRequest>,
) -> (StatusCode, Json<Value>) {
    if !admin_ok(&headers, &state.admin_bearer) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "unauthorized" })),
        );
    }
    match &state.store {
        StoreKind::Memory(store) => {
            match upsert_user(store.as_ref(), &req, state.bcrypt_cost) {
                Ok(resp) => (StatusCode::OK, Json(json!(resp))),
                Err(e) => (auth_status(&e), Json(err_json(&e))),
            }
        }
        StoreKind::Postgres(pool) => {
            let tenant = req.tenant_id.trim();
            let username = req.username.trim();
            let principal_id = req.principal_id.trim();
            if tenant.is_empty() || username.is_empty() || principal_id.is_empty() {
                let e = AuthError::EmptyField("tenant_id|username|principal_id");
                return (auth_status(&e), Json(err_json(&e)));
            }
            let password_hash = match hash_password_with_cost(&req.password, state.bcrypt_cost) {
                Ok(h) => h,
                Err(e) => return (auth_status(&e), Json(err_json(&e))),
            };
            let cred = Credential {
                tenant_id: tenant.to_string(),
                username: username.to_string(),
                principal_id: principal_id.to_string(),
                password_hash,
                status: CredentialStatus::Active,
            };
            match pg_store::upsert(pool, &cred).await {
                Ok(()) => (
                    StatusCode::OK,
                    Json(json!({
                        "tenant_id": tenant,
                        "username": username,
                        "principal_id": principal_id,
                        "status": "active",
                    })),
                ),
                Err(e) => (auth_status(&e), Json(err_json(&e))),
            }
        }
    }
}
