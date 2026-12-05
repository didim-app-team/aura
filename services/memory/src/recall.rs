//! Live short_term BM25 recall (lab inject E2E). Full hybrid RRF+HNSW = follow-up.

use crate::sqlx_client::OpenClient;
use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};

const SHORT_TERM_LIMIT: i64 = 4;

/// Session-scoped short_term BM25 / ILIKE (RLS via tenant GUC).
const RECALL_SHORT_TERM_SQL: &str = r#"
SELECT id::text AS id,
       memory_type::text AS memory_type,
       content,
       session_id,
       created_at
  FROM memory_items
 WHERE memory_type = 'short_term'
   AND ($1::text IS NULL OR session_id = $1)
   AND (
         $2::text = ''
         OR content_tsv @@ plainto_tsquery('simple', $2)
         OR content ILIKE '%' || $2 || '%'
       )
 ORDER BY created_at DESC
 LIMIT $3
"#;

pub fn recall_short_term_items<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    session_id: Option<&str>,
    query: &str,
) -> Result<Vec<Value>, StoreError> {
    with_tenant_tx(client, tenant_id, |c| {
        let sess = session_id
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| json!(s))
            .unwrap_or(Value::Null);
        let rows = c.query(
            RECALL_SHORT_TERM_SQL,
            &[sess, json!(query), json!(SHORT_TERM_LIMIT)],
        )?;
        Ok(rows
            .into_iter()
            .map(|row| {
                json!({
                    "memory_type": row.get("memory_type").cloned().unwrap_or(json!("short_term")),
                    "content": row.get("content").cloned().unwrap_or(json!("")),
                    "session_id": row.get("session_id").cloned().unwrap_or(Value::Null),
                    "id": row.get("id").cloned().unwrap_or(Value::Null),
                    "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
                })
            })
            .collect())
    })
}

/// Live Pooler recall; Lab RecordingClient → empty items (stub status).
pub fn recall_items_or_stub(
    tenant_id: &str,
    session_id: Option<&str>,
    query: &str,
) -> Result<(Vec<Value>, &'static str), StoreError> {
    let mut client = crate::sqlx_client::open_pg_client()?;
    match &client {
        OpenClient::Lab(_) => Ok((vec![], "accepted_stub")),
        OpenClient::Live(_) => {
            let items = recall_short_term_items(&mut client, tenant_id, session_id, query)?;
            Ok((items, "accepted"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stub_path_when_no_pooler_password() {
        let _g = crate::test_env_lock::lock();
        crate::test_env_lock::clear_database_env();
        let (items, status) =
            recall_items_or_stub("11111111-1111-4111-8111-111111111111", Some("s1"), "marker")
                .expect("stub ok");
        assert!(items.is_empty());
        assert_eq!(status, "accepted_stub");
    }
}
