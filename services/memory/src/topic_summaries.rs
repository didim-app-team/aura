//! memory_topic_summaries — session topic routing / cursor SoR.
//! Contract: ARCHITECTURE §5 · deploy/docs/memory-capture-topic-ltm.md
//! Inject SoR remains memory_items; this table is routing state only.

use crate::store::{PgClient, StoreError};
use serde_json::{json, Value};

/// No row comes back when another turn has changed the topic since this one read it: the summary would
/// drop that turn. The caller starts over.
pub const UPSERT_TOPIC_SUMMARY_SQL: &str = "\
INSERT INTO memory_topic_summaries (\
  topic_id, tenant_id, session_id, topic_title, summary_text, \
  turn_count, last_processed_turn_id, episodic_item_id, updated_at, created_at\
) VALUES (\
  $1::uuid, $2::uuid, $3, $4, $5, \
  $6, $7, $8::uuid, now(), now()\
) ON CONFLICT (topic_id) DO UPDATE SET \
  topic_title = EXCLUDED.topic_title, \
  summary_text = EXCLUDED.summary_text, \
  turn_count = EXCLUDED.turn_count, \
  last_processed_turn_id = EXCLUDED.last_processed_turn_id, \
  episodic_item_id = COALESCE(EXCLUDED.episodic_item_id, memory_topic_summaries.episodic_item_id), \
  updated_at = now() \
WHERE memory_topic_summaries.session_id = EXCLUDED.session_id \
  AND memory_topic_summaries.turn_count = EXCLUDED.turn_count - 1 \
RETURNING topic_id, session_id, topic_title, turn_count, last_processed_turn_id";

/// While a compliance.erase waits, a turn only continues topics from its own side of the approval.
pub const LIST_TOPICS_BY_SESSION_SQL: &str = "\
SELECT topic_id, topic_title, summary_text, turn_count, last_processed_turn_id, episodic_item_id, updated_at \
FROM memory_topic_summaries \
WHERE session_id = $1 \
AND memory_same_erase_side($2, last_processed_turn_id, updated_at, $3) \
ORDER BY updated_at DESC";

const OTHER_TITLES_SQL: &str = "\
SELECT topic_title FROM memory_topic_summaries \
WHERE tenant_id = $1::uuid AND session_id = $2 AND topic_id <> $3::uuid";

/// Titles are unique within a conversation: `title`, else `title (2)`, `title (3)`, …
pub fn free_title<C: PgClient>(client: &mut C, tenant_id: &str, topic: &TopicSummaryRow) -> Result<String, StoreError> {
    let rows = client.query(OTHER_TITLES_SQL, &[json!(tenant_id), json!(topic.session_id), json!(topic.topic_id)])?;
    let taken = |t: &str| rows.iter().any(|r| r["topic_title"] == t);
    let title = &topic.topic_title;
    let mut free = title.clone();
    let mut n = 2;
    while taken(&free) {
        free = format!("{title} ({n})");
        n += 1;
    }
    Ok(free)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TopicSummaryRow {
    pub topic_id: String,
    pub session_id: String,
    pub topic_title: String,
    pub summary_text: String,
    pub turn_count: i64,
    pub last_processed_turn_id: Option<String>,
    pub episodic_item_id: Option<String>,
}

impl TopicSummaryRow {
    pub fn to_value(&self) -> Value {
        json!({
            "topic_id": self.topic_id,
            "session_id": self.session_id,
            "topic_title": self.topic_title,
            "summary_text": self.summary_text,
            "turn_count": self.turn_count,
            "last_processed_turn_id": self.last_processed_turn_id,
            "episodic_item_id": self.episodic_item_id,
        })
    }
}

/// Skip re-summarize when cursor already advanced past this turn.
pub fn should_skip_turn(last_processed: Option<&str>, turn_id: Option<&str>) -> bool {
    matches!(
        (last_processed, turn_id),
        (Some(prev), Some(cur)) if !cur.is_empty() && prev == cur
    )
}

pub fn upsert_topic_summary<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    row: &TopicSummaryRow,
) -> Result<Value, StoreError> {
    let epi = row
        .episodic_item_id
        .as_ref()
        .map(|s| json!(s))
        .unwrap_or(Value::Null);
    let last = row
        .last_processed_turn_id
        .as_ref()
        .map(|s| json!(s))
        .unwrap_or(Value::Null);
    let rows = client.query(
        UPSERT_TOPIC_SUMMARY_SQL,
        &[
            json!(row.topic_id),
            json!(tenant_id),
            json!(row.session_id),
            json!(row.topic_title),
            json!(row.summary_text),
            json!(row.turn_count),
            last,
            epi,
        ],
    )?;
    let out = rows
        .into_iter()
        .next()
        .ok_or_else(|| StoreError::QueryFailed("topic_changed_meanwhile".into()))?;
    crate::audit::record(
        client,
        row.episodic_item_id.as_deref(),
        "topic",
        json!({
            "topic_id": row.topic_id,
            "session_id": row.session_id,
            "summary_sha256": crate::audit::sha256_hex(&row.summary_text),
            "turn_count": row.turn_count,
        }),
    )?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_skip_same_turn() {
        assert!(should_skip_turn(Some("t1"), Some("t1")));
        assert!(!should_skip_turn(Some("t1"), Some("t2")));
        assert!(!should_skip_turn(None, Some("t1")));
    }
}
