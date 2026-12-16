//! HTTP handlers for Chat History (`/v1/chat/sessions*`).
//! Served by `aura-memory-recall`; control-admin may proxy.

use crate::chat_history::{
    get_chat_session_pg, hide_chat_session_pg, hydrate, list_chat_messages_pg,
    list_chat_sessions_pg, recent_turns_pg, rename_chat_session_pg, resummarize_chat_session_pg,
    resummary_from_messages, ChatSessionRow,
};
use crate::pg_dsn::{database_url, pooler_dsn_from_env};
use crate::sqlx_client::SqlxClient;
use crate::store::with_tenant_tx;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::PgPool;
use std::sync::Arc;

#[derive(Clone)]
pub struct ChatHttpState {
    pub pool: Option<Arc<PgPool>>,
}

pub fn chat_routes(state: ChatHttpState) -> Router {
    Router::new()
        .route("/v1/chat/sessions", get(list_sessions))
        .route(
            "/v1/chat/sessions/{session_id}",
            patch(rename_session).delete(hide_session),
        )
        .route(
            "/v1/chat/sessions/{session_id}/resummarize",
            post(resummarize_session),
        )
        .route(
            "/v1/chat/sessions/{session_id}/hydrate",
            get(hydrate_session),
        )
        .with_state(state)
}

pub async fn connect_chat_pool() -> Option<Arc<PgPool>> {
    match pooler_dsn_from_env() {
        Ok(Some(dsn)) => {
            let url = database_url(&dsn);
            match SqlxClient::connect(&url).await {
                Ok(client) => Some(Arc::new(client.into_pool())),
                Err(e) => {
                    eprintln!("chat_http: sqlx connect failed ({e})");
                    None
                }
            }
        }
        Ok(None) => {
            eprintln!("chat_http: no Pooler password");
            None
        }
        Err(e) => {
            eprintln!("chat_http: DSN error ({e})");
            None
        }
    }
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok()).map(str::trim).filter(|s| !s.is_empty())
}

fn tenant_principal(headers: &HeaderMap) -> Result<(String, String), (StatusCode, Json<Value>)> {
    let tenant = header_str(headers, "x-aura-tenant-id")
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "tenant_id_required" })),
            )
        })?
        .to_string();
    let principal = header_str(headers, "x-aura-principal-id")
        .ok_or_else(|| {
            (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "principal_id_required" })),
            )
        })?
        .to_string();
    Ok((tenant, principal))
}

fn with_pool<T, F>(
    state: &ChatHttpState,
    tenant_id: &str,
    f: F,
) -> Result<T, (StatusCode, Json<Value>)>
where
    F: FnOnce(&mut SqlxClient) -> Result<T, crate::store::StoreError>,
{
    let pool = state.pool.as_ref().ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "chat_store_unavailable" })),
        )
    })?;
    let mut client = SqlxClient::from_pool(pool.as_ref().clone());
    with_tenant_tx(&mut client, tenant_id, |c| f(c)).map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
    })
}

async fn list_sessions(
    State(state): State<ChatHttpState>,
    headers: HeaderMap,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (tenant, principal) = tenant_principal(&headers)?;
    let rows = with_pool(&state, &tenant, |c| list_chat_sessions_pg(c, &principal))?;
    Ok(Json(json!({ "sessions": rows })))
}

#[derive(Debug, Deserialize)]
struct RenameBody {
    title: String,
}

async fn rename_session(
    State(state): State<ChatHttpState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(body): Json<RenameBody>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (tenant, principal) = tenant_principal(&headers)?;
    let row = with_pool(&state, &tenant, |c| {
        rename_chat_session_pg(c, &session_id, &principal, &body.title)
    })?;
    match row {
        Some(r) => Ok(Json(json!({ "session": r }))),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "session_not_found" })),
        )),
    }
}

async fn hide_session(
    State(state): State<ChatHttpState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (tenant, principal) = tenant_principal(&headers)?;
    let ok = with_pool(&state, &tenant, |c| {
        hide_chat_session_pg(c, &session_id, &principal)
    })?;
    if !ok {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "session_not_found" })),
        ));
    }
    Ok(Json(json!({ "ok": true, "session_id": session_id })))
}

async fn hydrate_session(
    State(state): State<ChatHttpState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (tenant, principal) = tenant_principal(&headers)?;
    let (row, turns, messages) = with_pool(&state, &tenant, |c| {
        let row = get_chat_session_pg(c, &session_id, &principal)?;
        if row.is_none() {
            // hidden / not owner → no transcript either
            return Ok((None, vec![], vec![]));
        }
        let turns = recent_turns_pg(c, &session_id).unwrap_or_default();
        // last: a failure here must not hide the summary fallback
        let messages = list_chat_messages_pg(c, &session_id, &principal).unwrap_or_default();
        Ok((row, turns, messages))
    })?;
    let Some(row) = row else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "session_not_found" })),
        ));
    };
    let session = ChatSessionRow {
        session_id: row
            .get("session_id")
            .and_then(|v| v.as_str())
            .unwrap_or(&session_id)
            .to_string(),
        principal_id: principal,
        agent_name: row
            .get("agent_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        agent_version: row
            .get("agent_version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        title: row
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        summary: row
            .get("summary")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        hidden: false,
    };
    let mut payload = hydrate(&session, turns);
    payload.messages = messages;
    Ok(Json(json!({
        "session_id": payload.session_id,
        "summary": payload.summary,
        "recent_turns": payload.recent_turns,
        "messages": payload.messages,
    })))
}

/// Owner-only: rebuild the session title/summary from its whole transcript (LLM Gateway).
async fn resummarize_session(
    State(state): State<ChatHttpState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let (tenant, principal) = tenant_principal(&headers)?;
    let unavailable = || {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "error": "summarizer_unavailable" })),
        )
    };
    let summarizer = crate::summarizer::LlmGatewaySummarizer::from_env().ok_or_else(unavailable)?;
    let (row, messages) = with_pool(&state, &tenant, |c| {
        let row = get_chat_session_pg(c, &session_id, &principal)?;
        if row.is_none() {
            return Ok((None, vec![]));
        }
        let messages = list_chat_messages_pg(c, &session_id, &principal)?;
        Ok((row, messages))
    })?;
    if row.is_none() {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "session_not_found" })),
        ));
    }
    let Some((title, summary)) = resummary_from_messages(&summarizer, &tenant, &messages)
        .map_err(|e| {
            eprintln!("memory-recall resummarize: {e}");
            unavailable()
        })?
    else {
        return Err((
            StatusCode::CONFLICT,
            Json(json!({ "error": "no_transcript" })),
        ));
    };
    let updated = with_pool(&state, &tenant, |c| {
        resummarize_chat_session_pg(c, &session_id, &principal, &title, &summary)
    })?;
    match updated {
        Some(row) => Ok(Json(row)),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "session_not_found" })),
        )),
    }
}
