//! Chat History catalog (chat-history-memory.md). Pure helpers + Pooler SQL.

use crate::store::{PgClient, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// `principal_id` of a conversation whose first turn named no user. The next user to come owns it.
pub const NO_OWNER: &str = "unknown";

/// Leftover builder-test conversations: the agent version is still ephemeral, or the
/// first transcript time is before `source.publish`. `updated_at` is only a fallback
/// when the session has no messages — capture can land after publish.
pub const EXCLUDE_BUILDER_TEST_SESSION_SQL: &str = "\
NOT EXISTS (\
SELECT 1 FROM source_meta src \
WHERE src.kind = 'agent' \
AND src.name = memory_chat_sessions.agent_name \
AND src.version = memory_chat_sessions.agent_version \
AND (\
src.ephemeral = true \
OR COALESCE((\
SELECT min(msg.created_at) FROM memory_chat_messages msg \
WHERE msg.session_id = memory_chat_sessions.session_id\
), memory_chat_sessions.updated_at) < (\
SELECT min(aud.at) FROM control_audit aud \
WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text\
)\
)\
)";

/// Recall/graph items whose `session_id` is a leftover builder-test conversation.
pub const EXCLUDE_BUILDER_TEST_ITEM_SQL: &str = "\
(i.session_id IS NULL OR NOT EXISTS (\
SELECT 1 FROM memory_chat_sessions m \
WHERE m.session_id = i.session_id \
AND EXISTS (\
SELECT 1 FROM source_meta src \
WHERE src.kind = 'agent' \
AND src.name = m.agent_name \
AND src.version = m.agent_version \
AND (\
src.ephemeral = true \
OR COALESCE((\
SELECT min(msg.created_at) FROM memory_chat_messages msg \
WHERE msg.session_id = m.session_id\
), m.updated_at) < (\
SELECT min(aud.at) FROM control_audit aud \
WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text\
)\
)\
)\
))";

/// The owner never changes. No row comes back when the conversation is someone else's.
pub const UPSERT_CHAT_SESSION_SQL: &str = "\
INSERT INTO memory_chat_sessions (\
  tenant_id, session_id, principal_id, agent_name, agent_version, title, summary, updated_at, hidden_at\
) VALUES (\
  $1::uuid, $2, $3, $4, $5, $6, $7, now(), NULL\
) ON CONFLICT (tenant_id, session_id) DO UPDATE SET \
  title = CASE WHEN memory_chat_sessions.title <> '' THEN memory_chat_sessions.title ELSE EXCLUDED.title END, \
  summary = EXCLUDED.summary, \
  agent_name = EXCLUDED.agent_name, \
  agent_version = EXCLUDED.agent_version, \
  principal_id = EXCLUDED.principal_id, \
  updated_at = now(), \
  hidden_at = NULL \
WHERE memory_chat_sessions.principal_id IN ('unknown', EXCLUDED.principal_id) \
RETURNING session_id, title, summary, principal_id, agent_name, agent_version, updated_at";

pub const LIST_CHAT_SESSIONS_SQL: &str = concat!(
    "SELECT session_id, title, summary, principal_id, agent_name, agent_version, updated_at ",
    "FROM memory_chat_sessions ",
    "WHERE principal_id = $1 AND hidden_at IS NULL AND ",
    "NOT EXISTS (",
    "SELECT 1 FROM source_meta src ",
    "WHERE src.kind = 'agent' ",
    "AND src.name = memory_chat_sessions.agent_name ",
    "AND src.version = memory_chat_sessions.agent_version ",
    "AND (",
    "src.ephemeral = true ",
    "OR COALESCE((",
    "SELECT min(msg.created_at) FROM memory_chat_messages msg ",
    "WHERE msg.session_id = memory_chat_sessions.session_id",
    "), memory_chat_sessions.updated_at) < (",
    "SELECT min(aud.at) FROM control_audit aud ",
    "WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text",
    ")",
    ")",
    ") ",
    "ORDER BY updated_at DESC ",
    "LIMIT 200"
);

pub const RENAME_CHAT_SESSION_SQL: &str = concat!(
    "UPDATE memory_chat_sessions SET title = $2, updated_at = now() ",
    "WHERE session_id = $1 AND principal_id = $3 AND hidden_at IS NULL AND ",
    "NOT EXISTS (",
    "SELECT 1 FROM source_meta src ",
    "WHERE src.kind = 'agent' ",
    "AND src.name = memory_chat_sessions.agent_name ",
    "AND src.version = memory_chat_sessions.agent_version ",
    "AND (",
    "src.ephemeral = true ",
    "OR COALESCE((",
    "SELECT min(msg.created_at) FROM memory_chat_messages msg ",
    "WHERE msg.session_id = memory_chat_sessions.session_id",
    "), memory_chat_sessions.updated_at) < (",
    "SELECT min(aud.at) FROM control_audit aud ",
    "WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text",
    ")",
    ")",
    ") ",
    "RETURNING session_id, title, summary, principal_id, agent_name, agent_version, updated_at"
);

pub const HIDE_CHAT_SESSION_SQL: &str = concat!(
    "UPDATE memory_chat_sessions SET hidden_at = now(), updated_at = now() ",
    "WHERE session_id = $1 AND principal_id = $2 AND hidden_at IS NULL AND ",
    "NOT EXISTS (",
    "SELECT 1 FROM source_meta src ",
    "WHERE src.kind = 'agent' ",
    "AND src.name = memory_chat_sessions.agent_name ",
    "AND src.version = memory_chat_sessions.agent_version ",
    "AND (",
    "src.ephemeral = true ",
    "OR COALESCE((",
    "SELECT min(msg.created_at) FROM memory_chat_messages msg ",
    "WHERE msg.session_id = memory_chat_sessions.session_id",
    "), memory_chat_sessions.updated_at) < (",
    "SELECT min(aud.at) FROM control_audit aud ",
    "WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text",
    ")",
    ")",
    ") ",
    "RETURNING session_id"
);

pub const GET_CHAT_SESSION_SQL: &str = concat!(
    "SELECT session_id, title, summary, principal_id, agent_name, agent_version, updated_at ",
    "FROM memory_chat_sessions ",
    "WHERE session_id = $1 AND principal_id = $2 AND hidden_at IS NULL AND ",
    "NOT EXISTS (",
    "SELECT 1 FROM source_meta src ",
    "WHERE src.kind = 'agent' ",
    "AND src.name = memory_chat_sessions.agent_name ",
    "AND src.version = memory_chat_sessions.agent_version ",
    "AND (",
    "src.ephemeral = true ",
    "OR COALESCE((",
    "SELECT min(msg.created_at) FROM memory_chat_messages msg ",
    "WHERE msg.session_id = memory_chat_sessions.session_id",
    "), memory_chat_sessions.updated_at) < (",
    "SELECT min(aud.at) FROM control_audit aud ",
    "WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text",
    ")",
    ")",
    ") ",
    "LIMIT 1"
);

/// Owner-only title/summary rewrite from the whole transcript (resummarize).
pub const RESUMMARIZE_CHAT_SESSION_SQL: &str = concat!(
    "UPDATE memory_chat_sessions SET title = $3, summary = $4 ",
    "WHERE session_id = $1 AND principal_id = $2 AND hidden_at IS NULL AND ",
    "NOT EXISTS (",
    "SELECT 1 FROM source_meta src ",
    "WHERE src.kind = 'agent' ",
    "AND src.name = memory_chat_sessions.agent_name ",
    "AND src.version = memory_chat_sessions.agent_version ",
    "AND (",
    "src.ephemeral = true ",
    "OR COALESCE((",
    "SELECT min(msg.created_at) FROM memory_chat_messages msg ",
    "WHERE msg.session_id = memory_chat_sessions.session_id",
    "), memory_chat_sessions.updated_at) < (",
    "SELECT min(aud.at) FROM control_audit aud ",
    "WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text",
    ")",
    ")",
    ") ",
    "RETURNING session_id, title, summary, principal_id, agent_name, agent_version, updated_at"
);

/// Recent topic heads as hydrate “turns” (not AG-UI verbatim).
pub const LIST_RECENT_TURNS_SQL: &str = "\
SELECT topic_title, summary_text FROM memory_topic_summaries \
WHERE session_id = $1 \
ORDER BY updated_at DESC \
LIMIT 20";

/// Verbatim user/assistant text per turn — idempotent on JetStream redelivery.
/// `created_at` = when the user asked: a turn that had to be retried still sorts before the next one.
pub const INSERT_CHAT_MESSAGE_SQL: &str = "\
INSERT INTO memory_chat_messages (\
  tenant_id, session_id, principal_id, turn_id, idx, role, content, parts, created_at\
) VALUES (\
  $1::uuid, $2, $3, $4, $5::integer, $6, $7, $8::jsonb, memory_source_time($4, now())\
) ON CONFLICT (tenant_id, session_id, turn_id, idx) DO NOTHING";

/// Latest N messages in chronological order (owner check via principal_id).
pub const LIST_CHAT_MESSAGES_SQL: &str = "\
SELECT role, content, parts, turn_id, created_at FROM (\
  SELECT role, content, parts, turn_id, idx, created_at FROM memory_chat_messages \
  WHERE session_id = $1 AND principal_id = $2 \
  ORDER BY created_at DESC, idx DESC \
  LIMIT 500\
) m ORDER BY created_at ASC, idx ASC";

/// Max stored characters per message (chat-history-memory.md).
pub const CHAT_MESSAGE_MAX_CHARS: usize = 64 * 1024;

/// One verbatim chat message from capture `recent_turns`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatTurnMessage {
    pub role: String,
    pub content: String,
    /// Reduced turn parts (text · tool-call · a2ui) — `[]` when absent.
    #[serde(default)]
    pub parts: Vec<Value>,
}

/// `recent_turns` → user/assistant messages (other roles and empty ones dropped, long text cut).
/// A message with no text but with parts (e.g. A2UI-only answer) is kept.
pub fn chat_messages_from_turns(turns: &[Value]) -> Vec<ChatTurnMessage> {
    turns
        .iter()
        .filter_map(|t| {
            let role = t.get("role").and_then(|v| v.as_str())?;
            if role != "user" && role != "assistant" {
                return None;
            }
            let content = t
                .get("content")
                .or_else(|| t.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let parts: Vec<Value> = t
                .get("parts")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter(|p| p.is_object()).cloned().collect())
                .unwrap_or_default();
            if content.trim().is_empty() && parts.is_empty() {
                return None;
            }
            Some(ChatTurnMessage {
                role: role.to_string(),
                content: content.chars().take(CHAT_MESSAGE_MAX_CHARS).collect(),
                parts,
            })
        })
        .collect()
}

/// Insert one turn's messages (idx = position in the turn).
pub fn insert_chat_messages_pg<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    session_id: &str,
    principal_id: &str,
    turn_id: &str,
    messages: &[ChatTurnMessage],
) -> Result<(), StoreError> {
    for (i, m) in messages.iter().enumerate() {
        client.query(
            INSERT_CHAT_MESSAGE_SQL,
            &[
                json!(tenant_id),
                json!(session_id),
                json!(principal_id),
                json!(turn_id),
                json!(i as i64),
                json!(m.role),
                json!(m.content),
                Value::String(serde_json::to_string(&m.parts).unwrap_or_else(|_| "[]".into())),
            ],
        )?;
    }
    if !messages.is_empty() {
        let joined: String = messages.iter().map(|m| m.content.as_str()).collect::<Vec<_>>().join("\n");
        crate::audit::record(
            client,
            None,
            "chat",
            json!({
                "op": "messages_insert",
                "session_id": session_id,
                "turn_id": turn_id,
                "message_count": messages.len(),
                "messages_sha256": crate::audit::sha256_hex(&joined),
            }),
        )?;
    }
    Ok(())
}

pub fn list_chat_messages_pg<C: PgClient>(
    client: &mut C,
    session_id: &str,
    principal_id: &str,
) -> Result<Vec<Value>, StoreError> {
    client.query(
        LIST_CHAT_MESSAGES_SQL,
        &[json!(session_id), json!(principal_id)],
    )
}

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
    /// Verbatim `{role, content, turn_id, created_at}` rows, oldest first.
    #[serde(default)]
    pub messages: Vec<Value>,
}

pub fn hydrate(row: &ChatSessionRow, recent_turns: Vec<String>) -> HydratePayload {
    HydratePayload {
        session_id: row.session_id.clone(),
        summary: row.summary.clone(),
        recent_turns,
        messages: vec![],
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
    let out = rows
        .into_iter()
        .next()
        .ok_or(StoreError::SessionOwnerMismatch)?;
    crate::audit::record(
        client,
        None,
        "chat",
        json!({
            "op": "session_upsert",
            "session_id": p.session_id,
            "title_sha256": crate::audit::sha256_hex(p.title),
            "summary_sha256": crate::audit::sha256_hex(p.summary),
        }),
    )?;
    Ok(out)
}

const SESSION_OWNER_SQL: &str = "\
SELECT principal_id FROM memory_chat_sessions WHERE session_id = $1 AND principal_id <> 'unknown'";

/// May this user read and continue the conversation? Yes when it is theirs or nobody's yet.
pub fn may_use_session<C: PgClient>(client: &mut C, session_id: &str, principal_id: Option<&str>) -> Result<bool, StoreError> {
    let rows = client.query(SESSION_OWNER_SQL, &[json!(session_id)])?;
    Ok(rows.first().is_none_or(|r| r["principal_id"].as_str() == principal_id))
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
    let out = rows.into_iter().next();
    if out.is_some() {
        crate::audit::record(
            client,
            None,
            "chat",
            json!({
                "op": "rename",
                "session_id": session_id,
                "title_sha256": crate::audit::sha256_hex(title),
            }),
        )?;
    }
    Ok(out)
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
    let ok = !rows.is_empty();
    if ok {
        crate::audit::record(
            client,
            None,
            "chat",
            json!({ "op": "hide", "session_id": session_id }),
        )?;
    }
    Ok(ok)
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
    fn messages_from_turns_keeps_user_and_assistant_text() {
        let long = "x".repeat(CHAT_MESSAGE_MAX_CHARS + 10);
        let out = chat_messages_from_turns(&[
            json!({"role": "user", "content": "서울 날씨"}),
            json!({"role": "tool", "content": "{}"}),
            json!({"role": "assistant", "content": "  "}),
            json!({"role": "assistant", "text": long}),
            json!({"content": "no role"}),
        ]);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0], ChatTurnMessage { role: "user".into(), content: "서울 날씨".into(), parts: vec![] });
        assert_eq!(out[1].role, "assistant");
        assert_eq!(out[1].content.chars().count(), CHAT_MESSAGE_MAX_CHARS);
    }

    #[test]
    fn insert_messages_one_row_per_message_with_turn_index() {
        let mut client = crate::store::RecordingClient::default();
        insert_chat_messages_pg(
            &mut client,
            "t",
            "s",
            "u",
            "turn:r1",
            &[
                ChatTurnMessage { role: "user".into(), content: "q".into(), parts: vec![] },
                ChatTurnMessage { role: "assistant".into(), content: "a".into(), parts: vec![json!({"type": "a2ui", "messages": [{"surfaceUpdate": {}}]})] },
            ],
        )
        .unwrap();
        assert_eq!(client.calls.len(), 3); // two inserts + one audit
        assert!(client.calls[0].0.contains("ON CONFLICT"));
        assert!(client.calls[2].0.contains("INSERT INTO memory_audit"));
        let audit_blob = serde_json::to_string(&client.calls[2].1).unwrap();
        assert!(!audit_blob.contains("\"q\""));
        assert!(!audit_blob.contains("\"a\""));
        assert_eq!(client.calls[0].1[3], json!("turn:r1"));
        assert_eq!(client.calls[0].1[4], json!(0));
        assert_eq!(client.calls[1].1[4], json!(1));
        assert_eq!(client.calls[1].1[5], json!("assistant"));
        // parts are bound as JSON text for $8::jsonb
        let parts: Value = serde_json::from_str(client.calls[1].1[7].as_str().unwrap()).unwrap();
        assert_eq!(parts[0]["type"], json!("a2ui"));
        assert_eq!(client.calls[0].1[7], json!("[]"));
    }

    #[test]
    fn parts_only_answer_is_kept_and_non_object_parts_dropped() {
        let out = chat_messages_from_turns(&[json!({
            "role": "assistant",
            "content": "",
            "parts": [{"type": "a2ui", "messages": []}, "junk", 3]
        })]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].parts, vec![json!({"type": "a2ui", "messages": []})]);
    }

    #[test]
    fn list_messages_scoped_to_owner_oldest_first() {
        assert!(LIST_CHAT_MESSAGES_SQL.contains("principal_id = $2"));
        assert!(LIST_CHAT_MESSAGES_SQL.trim_end().ends_with("ORDER BY created_at ASC, idx ASC"));
    }

    #[test]
    fn upsert_keeps_existing_title_so_renames_survive_later_turns() {
        assert!(UPSERT_CHAT_SESSION_SQL.contains(
            "title = CASE WHEN memory_chat_sessions.title <> '' THEN memory_chat_sessions.title ELSE EXCLUDED.title END"
        ));
    }

    #[test]
    fn sql_mentions_table() {
        assert!(UPSERT_CHAT_SESSION_SQL.contains("memory_chat_sessions"));
        assert!(LIST_CHAT_SESSIONS_SQL.contains("hidden_at IS NULL"));
        assert!(LIST_CHAT_SESSIONS_SQL.contains("src.ephemeral = true"));
        assert!(LIST_CHAT_SESSIONS_SQL.contains("source.publish"));
        assert!(GET_CHAT_SESSION_SQL.contains("src.ephemeral = true"));
        assert!(GET_CHAT_SESSION_SQL.contains("source.publish"));
        assert!(EXCLUDE_BUILDER_TEST_SESSION_SQL.contains("src.ephemeral = true"));
        assert!(EXCLUDE_BUILDER_TEST_ITEM_SQL.contains("source.publish"));
    }
}

/// Whole-session title/summary from `memory_chat_messages` rows (oldest first).
pub fn resummary_from_messages(
    summarizer: &dyn crate::summarizer::Summarizer,
    tenant_id: &str,
    rows: &[Value],
) -> Result<Option<(String, String)>, crate::summarizer::SummarizerError> {
    let transcript = crate::summarizer::transcript_from_messages(rows);
    if transcript.trim().is_empty() {
        return Ok(None);
    }
    let out = summarizer.summarize(tenant_id, &[], &transcript)?;
    Ok(Some((out.title, out.summary)))
}

pub fn resummarize_chat_session_pg<C: PgClient>(
    client: &mut C,
    session_id: &str,
    principal_id: &str,
    title: &str,
    summary: &str,
) -> Result<Option<Value>, StoreError> {
    let rows = client.query(
        RESUMMARIZE_CHAT_SESSION_SQL,
        &[json!(session_id), json!(principal_id), json!(title), json!(summary)],
    )?;
    let out = rows.into_iter().next();
    if out.is_some() {
        crate::audit::record(
            client,
            None,
            "chat",
            json!({
                "op": "resummarize",
                "session_id": session_id,
                "title_sha256": crate::audit::sha256_hex(title),
                "summary_sha256": crate::audit::sha256_hex(summary),
            }),
        )?;
    }
    Ok(out)
}

#[cfg(test)]
mod resummary_tests {
    use super::*;
    use crate::summarizer::{LlmSummary, Summarizer, SummarizerError};

    struct Echo;
    impl Summarizer for Echo {
        fn summarize(&self, _t: &str, c: &[Value], transcript: &str) -> Result<LlmSummary, SummarizerError> {
            assert!(c.is_empty(), "whole-session summary has no topic candidates");
            Ok(LlmSummary { topic_id: None, title: "제목".into(), summary: transcript.to_string() })
        }
        fn user_facts(&self, _t: &str, _q: &str, _k: &[Value]) -> Result<Vec<Value>, SummarizerError> {
            unreachable!()
        }
        fn triples(&self, _t: &str, _s: &str, _turn: &str, _k: &[Value]) -> Result<Vec<Value>, SummarizerError> {
            Ok(vec![])
        }
    }

    #[test]
    fn resummary_reads_whole_transcript() {
        let rows = vec![
            json!({"role": "user", "content": "서울 날씨"}),
            json!({"role": "assistant", "content": "맑음"}),
        ];
        let (title, summary) = resummary_from_messages(&Echo, "t", &rows).unwrap().unwrap();
        assert_eq!(title, "제목");
        assert_eq!(summary, "사용자: 서울 날씨\n에이전트: 맑음");
        assert!(resummary_from_messages(&Echo, "t", &[]).unwrap().is_none());
    }

    #[test]
    fn resummarize_sql_is_owner_scoped_and_keeps_updated_at() {
        assert!(RESUMMARIZE_CHAT_SESSION_SQL.contains("principal_id = $2"));
        assert!(RESUMMARIZE_CHAT_SESSION_SQL.contains("hidden_at IS NULL"));
        assert!(!RESUMMARIZE_CHAT_SESSION_SQL.contains("updated_at ="));
    }
}
