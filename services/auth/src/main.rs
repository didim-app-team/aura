//! aura-auth HTTP — local login + oidc exchange + admin user upsert (chat-authn-edge.md).

use aura_auth::{
    auth_mode_response, change_password, hash_password_with_cost, login, login_with_credential,
    oidc_exchange, oidc_gate_ok, pg_store, upsert_user, AuthError, ChangePasswordRequest,
    Credential, CredentialStatus, LoginRequest, MemoryStore, OidcExchangeRequest, UpsertUserRequest,
    BCRYPT_COST,
};
use aura_principal::{verify_principal, VerifyMode};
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
    auth_mode: String,
    oidc_exchange_secret: String,
}

#[tokio::main]
async fn main() {
    aura_log::init();
    // No fallback: with a known key anybody can sign a login.
    let hmac_secret = env::var("AURA_HMAC_SECRET")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .expect("AURA_HMAC_SECRET not set");
    let admin_bearer = env::var("AURA_ADMIN_BEARER").unwrap_or_else(|_| "ops-dev-token".into());
    let ttl_secs: i64 = env::var("AURA_AUTH_TTL_SECS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3600);
    let auth_mode = env::var("AURA_AUTH_MODE").unwrap_or_else(|_| "local".into());
    let oidc_exchange_secret = env::var("AURA_OIDC_EXCHANGE_SECRET").unwrap_or_default();
    let store_kind = env::var("AURA_AUTH_STORE").unwrap_or_else(|_| "memory".into());
    let store = if store_kind.eq_ignore_ascii_case("postgres") {
        let dsn = pooler_dsn_from_env().expect("postgres store requires Pooler DSN env");
        let pool = pg_store::connect(&dsn).await.expect("pg connect");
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
        auth_mode,
        oidc_exchange_secret,
    };

    let app = Router::new()
        .route("/healthz", get(|| async { "ok" }))
        .route("/auth/mode", get(handle_mode))
        .route("/auth/login", post(handle_login))
        .route("/auth/password", post(handle_change_password))
        .route("/auth/users", put(handle_upsert))
        .route("/auth/oidc/exchange", post(handle_oidc_exchange))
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
    let status = match err {
        AuthError::InvalidCredentials | AuthError::EmptyField(_) | AuthError::Forbidden => {
            StatusCode::UNAUTHORIZED
        }
        AuthError::BadRequest(_) => StatusCode::BAD_REQUEST,
        AuthError::Disabled => StatusCode::FORBIDDEN,
        AuthError::OidcDisabled => StatusCode::NOT_FOUND,
        AuthError::HashFailed | AuthError::TokenFailed | AuthError::Store(_) => {
            StatusCode::INTERNAL_SERVER_ERROR
        }
    };
    if status.is_server_error() {
        tracing::error!("request failed: {err}");
    }
    status
}

fn err_json(err: &AuthError) -> Value {
    json!({ "error": err.to_string() })
}

fn exchange_enabled(state: &AppState) -> bool {
    !state.oidc_exchange_secret.is_empty()
        && (state.auth_mode.eq_ignore_ascii_case("oidc")
            || env_flag("AURA_OIDC_EXCHANGE_ALWAYS"))
}

fn env_flag(name: &str) -> bool {
    matches!(
        env::var(name).unwrap_or_default().to_ascii_lowercase().as_str(),
        "1" | "true" | "yes" | "on"
    )
}

async fn handle_mode(State(state): State<AppState>) -> Json<Value> {
    Json(json!(auth_mode_response(
        &state.auth_mode,
        exchange_enabled(&state)
    )))
}

async fn handle_login(
    State(state): State<AppState>,
    Json(req): Json<LoginRequest>,
) -> (StatusCode, Json<Value>) {
    match &state.store {
        StoreKind::Memory(store) => {
            // Memory lab: tenant_id must already be UUID (no tenant_meta).
            match login(store.as_ref(), &state.hmac_secret, &req, state.ttl_secs) {
                Ok(resp) => (StatusCode::OK, Json(json!(resp))),
                Err(e) => (auth_status(&e), Json(err_json(&e))),
            }
        }
        StoreKind::Postgres(pool) => {
            let tenant_raw = req.tenant_id.trim();
            let user = req.username.trim();
            if tenant_raw.is_empty() || user.is_empty() || req.password.is_empty() {
                let e = AuthError::EmptyField("tenant_id|username|password");
                return (auth_status(&e), Json(err_json(&e)));
            }
            let tenant = match pg_store::resolve_tenant_id(pool, tenant_raw).await {
                Ok(id) => id,
                Err(e) => return (auth_status(&e), Json(err_json(&e))),
            };
            match pg_store::get(pool, &tenant, user).await {
                Ok(None) => {
                    let e = AuthError::InvalidCredentials;
                    (auth_status(&e), Json(err_json(&e)))
                }
                Ok(Some(cred)) => {
                    match login_with_credential(
                        &state.hmac_secret,
                        &tenant,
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
    let Some(raw) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let token = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .unwrap_or(raw);
    token == expected
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

async fn handle_oidc_exchange(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<OidcExchangeRequest>>,
) -> (StatusCode, Json<Value>) {
    if !exchange_enabled(&state) {
        let e = AuthError::OidcDisabled;
        return (auth_status(&e), Json(err_json(&e)));
    }
    let gate = header_str(&headers, "x-aura-oidc-gate");
    if !oidc_gate_ok(gate, &state.oidc_exchange_secret) {
        let e = AuthError::Forbidden;
        return (auth_status(&e), Json(err_json(&e)));
    }

    let mut req = body.map(|Json(b)| b).unwrap_or(OidcExchangeRequest {
        tenant_id: String::new(),
        principal_id: String::new(),
        email: None,
        groups: None,
    });
    if req.tenant_id.trim().is_empty() {
        if let Some(t) = header_str(&headers, "x-aura-tenant-id") {
            req.tenant_id = t.to_string();
        }
    }
    if req.principal_id.trim().is_empty() {
        if let Some(p) = header_str(&headers, "x-aura-principal-id")
            .or_else(|| header_str(&headers, "x-auth-request-user"))
            .or_else(|| header_str(&headers, "x-auth-request-preferred-username"))
        {
            req.principal_id = p.to_string();
        }
    }
    if req.email.is_none() {
        if let Some(e) = header_str(&headers, "x-auth-request-email") {
            req.email = Some(e.to_string());
        }
    }

    match oidc_exchange(&state.hmac_secret, &req, state.ttl_secs) {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
        Err(e) => (auth_status(&e), Json(err_json(&e))),
    }
}

async fn handle_change_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ChangePasswordRequest>,
) -> (StatusCode, Json<Value>) {
    let auth_header = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok());
    let principal = match verify_principal(
        &VerifyMode::Hmac {
            secret: state.hmac_secret.clone(),
        },
        auth_header,
        None,
        None,
    ) {
        Ok(p) => p,
        Err(_) => {
            let e = AuthError::InvalidCredentials;
            return (auth_status(&e), Json(err_json(&e)));
        }
    };

    match &state.store {
        StoreKind::Memory(store) => match change_password(
            store.as_ref(),
            &principal.tenant_id,
            &principal.principal_id,
            &req,
            state.bcrypt_cost,
        ) {
            Ok(resp) => (StatusCode::OK, Json(json!(resp))),
            Err(e) => (auth_status(&e), Json(err_json(&e))),
        },
        StoreKind::Postgres(pool) => {
            match pg_store::get_by_principal(pool, &principal.tenant_id, &principal.principal_id)
                .await
            {
                Ok(None) => {
                    let e = AuthError::InvalidCredentials;
                    (auth_status(&e), Json(err_json(&e)))
                }
                Ok(Some(cred)) => {
                    if cred.status == CredentialStatus::Disabled {
                        let e = AuthError::Disabled;
                        return (auth_status(&e), Json(err_json(&e)));
                    }
                    if req.current_password.is_empty() {
                        let e = AuthError::BadRequest("current_password");
                        return (auth_status(&e), Json(err_json(&e)));
                    }
                    if req.new_password.is_empty() {
                        let e = AuthError::BadRequest("new_password");
                        return (auth_status(&e), Json(err_json(&e)));
                    }
                    if req.new_password == req.current_password {
                        let e = AuthError::BadRequest("same_password");
                        return (auth_status(&e), Json(err_json(&e)));
                    }
                    match aura_auth::verify_password(&req.current_password, &cred.password_hash) {
                        Ok(false) => {
                            let e = AuthError::InvalidCredentials;
                            (auth_status(&e), Json(err_json(&e)))
                        }
                        Err(e) => (auth_status(&e), Json(err_json(&e))),
                        Ok(true) => {
                            let password_hash =
                                match hash_password_with_cost(&req.new_password, state.bcrypt_cost)
                                {
                                    Ok(h) => h,
                                    Err(e) => return (auth_status(&e), Json(err_json(&e))),
                                };
                            let next = Credential {
                                tenant_id: cred.tenant_id,
                                username: cred.username,
                                principal_id: cred.principal_id,
                                password_hash,
                                status: CredentialStatus::Active,
                            };
                            match pg_store::upsert(pool, &next).await {
                                Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
                                Err(e) => (auth_status(&e), Json(err_json(&e))),
                            }
                        }
                    }
                }
                Err(e) => (auth_status(&e), Json(err_json(&e))),
            }
        }
    }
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
        StoreKind::Memory(store) => match upsert_user(store.as_ref(), &req, state.bcrypt_cost) {
            Ok(resp) => (StatusCode::OK, Json(json!(resp))),
            Err(e) => (auth_status(&e), Json(err_json(&e))),
        },
        StoreKind::Postgres(pool) => {
            let tenant = req.tenant_id.trim();
            let username = req.username.trim();
            let principal_id = req.principal_id.trim();
            if tenant.is_empty() || username.is_empty() || principal_id.is_empty() {
                let e = AuthError::EmptyField("tenant_id|username|principal_id");
                return (auth_status(&e), Json(err_json(&e)));
            }
            if principal_id == "aura-eval" {
                let e = AuthError::BadRequest("principal_reserved");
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
