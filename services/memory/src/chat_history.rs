//! Chat History catalog (chat-history-memory.md). Pure helpers + Pooler SQL.

use crate::store::{PgClient, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const UPSERT_CHAT_SESSION_SQL: &str = "\
INSERT INTO memory_chat_sessions (\
  tenant_id, session_id, principal_id, agent_name, agent_version, title, summary, updated_at, hidden_at\
) VALUES (\
  $1::uuid, $2, $3, $4, $5, $6, $7, now(), NULL\
) ON CONFLICT (tenant_id, session_id) DO UPDATE SET \
  title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE memory_chat_sessions.title END, \
  summary = EXCLUDED.summary, \
  agent_name = EXCLUDED.agent_name, \
  agent_version = EXCLUDED.agent_version, \
  principal_id = EXCLUDED.principal_id, \
  updated_at = now(), \
  hidden_at = NULL \
RETURNING session_id, title, summary, principal_id, agent_name, agent_version, updated_at";

pub const LIST_CHAT_SESSIONS_SQL: &str = "\
SELECT session_id, title, summary, principal_id, agent_name, agent_version, updated_at \
FROM memory_chat_sessions \
WHERE principal_id = $1 AND hidden_at IS NULL \
ORDER BY updated_at DESC \
LIMIT 200";

pub const RENAME_CHAT_SESSION_SQL: &str = "\
UPDATE memory_chat_sessions SET title = $2, updated_at = now() \
WHERE session_id = $1 AND principal_id = $3 AND hidden_at IS NULL \
RETURNING session_id, title, summary, principal_id, agent_name, agent_version, updated_at";

pub const HIDE_CHAT_SESSION_SQL: &str = "\
UPDATE memory_chat_sessions SET hidden_at = now(), updated_at = now() \
WHERE session_id = $1 AND principal_id = $2 AND hidden_at IS NULL \
RETURNING session_id";

pub const GET_CHAT_SESSION_SQL: &str = "\
SELECT session_id, title, summary, principal_id, agent_name, agent_version, updated_at \
FROM memory_chat_sessions \
WHERE session_id = $1 AND principal_id = $2 AND hidden_at IS NULL \
LIMIT 1";

/// Recent topic heads as hydrate “turns” (not AG-UI verbatim).
pub const LIST_RECENT_TURNS_SQL: &str = "\
SELECT topic_title, summary_text FROM memory_topic_summaries \
WHERE session_id = $1 \
ORDER BY updated_at DESC \
LIMIT 20";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatSessionRow {
    pub session_id: String,
    pub principal_id: String,
    pub agent_name: String,
    pub agent_version: String,
    pub title: String,
    pub summary: String,
    pub hidden: bool,
}

/// Upsert title/summary after a turn (in-memory / tests).
pub fn upsert_session(
    rows: &mut Vec<ChatSessionRow>,
    session_id: &str,
    principal_id: &str,
    agent_name: &str,
    agent_version: &str,
    title: Option<&str>,
    summary: Option<&str>,
) {
    if let Some(row) = rows.iter_mut().find(|r| r.session_id == session_id) {
        if let Some(t) = title {
            if !t.trim().is_empty() {
                row.title = t.to_string();
            }
        }
        if let Some(s) = summary {
            row.summary = s.to_string();
        }
        row.hidden = false;
        return;
    }
    rows.push(ChatSessionRow {
        session_id: session_id.to_string(),
        principal_id: principal_id.to_string(),
        agent_name: agent_name.to_string(),
        agent_version: agent_version.to_string(),
        title: title.unwrap_or("").to_string(),
        summary: summary.unwrap_or("").to_string(),
        hidden: false,
    });
}

pub fn rename_session(rows: &mut [ChatSessionRow], session_id: &str, title: &str) -> bool {
    if let Some(row) = rows.iter_mut().find(|r| r.session_id == session_id) {
        row.title = title.to_string();
        true
    } else {
        false
    }
}

pub fn hide_session(rows: &mut [ChatSessionRow], session_id: &str) -> bool {
    if let Some(row) = rows.iter_mut().find(|r| r.session_id == session_id) {
        row.hidden = true;
        true
    } else {
        false
    }
}

pub fn list_for_principal<'a>(
    rows: &'a [ChatSessionRow],
    principal_id: &str,
) -> Vec<&'a ChatSessionRow> {
    rows.iter()
        .filter(|r| !r.hidden && r.principal_id == principal_id)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HydratePayload {
    pub session_id: String,
    pub summary: String,
    pub recent_turns: Vec<String>,
}

pub fn hydrate(row: &ChatSessionRow, recent_turns: Vec<String>) -> HydratePayload {
    HydratePayload {
        session_id: row.session_id.clone(),
        summary: row.summary.clone(),
        recent_turns,
    }
}

/// Params for [`upsert_chat_session_pg`] (keeps clippy `too_many_arguments` happy).
#[derive(Debug, Clone, Copy)]
pub struct UpsertChatSessionPg<'a> {
    pub tenant_id: &'a str,
    pub session_id: &'a str,
    pub principal_id: &'a str,
    pub agent_name: &'a str,
    pub agent_version: &'a str,
    pub title: &'a str,
    pub summary: &'a str,
}

pub fn upsert_chat_session_pg<C: PgClient>(
    client: &mut C,
    p: UpsertChatSessionPg<'_>,
) -> Result<Value, StoreError> {
    let rows = client.query(
        UPSERT_CHAT_SESSION_SQL,
        &[
            json!(p.tenant_id),
            json!(p.session_id),
            json!(p.principal_id),
            json!(p.agent_name),
            json!(p.agent_version),
            json!(p.title),
            json!(p.summary),
        ],
    )?;
    rows.into_iter()
        .next()
        .ok_or_else(|| StoreError::QueryFailed("chat_session_upsert_empty".into()))
}

pub fn list_chat_sessions_pg<C: PgClient>(
    client: &mut C,
    principal_id: &str,
) -> Result<Vec<Value>, StoreError> {
    client.query(LIST_CHAT_SESSIONS_SQL, &[json!(principal_id)])
}

pub fn rename_chat_session_pg<C: PgClient>(
    client: &mut C,
    session_id: &str,
    principal_id: &str,
    title: &str,
) -> Result<Option<Value>, StoreError> {
    let rows = client.query(
        RENAME_CHAT_SESSION_SQL,
        &[json!(session_id), json!(title), json!(principal_id)],
    )?;
    Ok(rows.into_iter().next())
}

pub fn hide_chat_session_pg<C: PgClient>(
    client: &mut C,
    session_id: &str,
    principal_id: &str,
) -> Result<bool, StoreError> {
    let rows = client.query(
        HIDE_CHAT_SESSION_SQL,
        &[json!(session_id), json!(principal_id)],
    )?;
    Ok(!rows.is_empty())
}

pub fn get_chat_session_pg<C: PgClient>(
    client: &mut C,
    session_id: &str,
    principal_id: &str,
) -> Result<Option<Value>, StoreError> {
    let rows = client.query(
        GET_CHAT_SESSION_SQL,
        &[json!(session_id), json!(principal_id)],
    )?;
    Ok(rows.into_iter().next())
}

pub fn recent_turns_pg<C: PgClient>(
    client: &mut C,
    session_id: &str,
) -> Result<Vec<String>, StoreError> {
    let rows = client.query(LIST_RECENT_TURNS_SQL, &[json!(session_id)])?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let title = r
                .get("topic_title")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let summary = r
                .get("summary_text")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let head = summary.lines().next().unwrap_or(summary).trim();
            if title.is_empty() {
                head.to_string()
            } else if head.is_empty() {
                title.to_string()
            } else {
                format!("{title}: {head}")
            }
        })
        .filter(|s| !s.is_empty())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upsert_rename_hide_list() {
        let mut rows = vec![];
        upsert_session(
            &mut rows,
            "s1",
            "u1",
            "agent",
            "1.0.0",
            Some("Hello"),
            Some("sum"),
        );
        assert_eq!(rows.len(), 1);
        assert!(rename_session(&mut rows, "s1", "Renamed"));
        assert_eq!(rows[0].title, "Renamed");
        let listed = list_for_principal(&rows, "u1");
        assert_eq!(listed.len(), 1);
        assert!(hide_session(&mut rows, "s1"));
        assert!(list_for_principal(&rows, "u1").is_empty());
    }

    #[test]
    fn hydrate_includes_summary() {
        let row = ChatSessionRow {
            session_id: "s".into(),
            principal_id: "u".into(),
            agent_name: "a".into(),
            agent_version: "v".into(),
            title: "t".into(),
            summary: "about cats".into(),
            hidden: false,
        };
        let h = hydrate(&row, vec!["user: hi".into()]);
        assert_eq!(h.summary, "about cats");
        assert_eq!(h.recent_turns.len(), 1);
    }

    #[test]
    fn sql_mentions_table() {
        assert!(UPSERT_CHAT_SESSION_SQL.contains("memory_chat_sessions"));
        assert!(LIST_CHAT_SESSIONS_SQL.contains("hidden_at IS NULL"));
    }
}
