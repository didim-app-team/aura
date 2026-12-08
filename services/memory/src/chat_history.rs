//! Chat History catalog helpers (chat-history-memory.md). Pure upsert/list logic.

use serde::{Deserialize, Serialize};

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

/// Upsert title/summary after a turn (capture path).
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

/// Visible sessions for sidebar (principal-owned, not hidden).
pub fn list_for_principal<'a>(
    rows: &'a [ChatSessionRow],
    principal_id: &str,
) -> Vec<&'a ChatSessionRow> {
    rows.iter()
        .filter(|r| !r.hidden && r.principal_id == principal_id)
        .collect()
}

/// Hydrate payload for UI reopen — summary + placeholder recent turns (memory-backed).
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
}
