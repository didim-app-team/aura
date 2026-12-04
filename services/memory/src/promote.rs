//! consolidate type-promotion rules + soft_close/insert_promoted SQL
//! (ARCHITECTURE §5 · Node promote.js parity).
//!
//! Live sqlx Pooler wiring is a follow-up; this module owns the write SQL and
//! GUC transaction shape. Never UPDATE memory_type in place (LIST partitions).

use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};
use std::collections::HashSet;
use thiserror::Error;

fn allowed_transitions() -> HashSet<&'static str> {
    HashSet::from([
        "short_term->episodic",
        "episodic->long_term",
        "episodic->semantic",
    ])
}

fn valid_reasons() -> HashSet<&'static str> {
    HashSet::from(["session_boundary", "recurrence", "llm_extract", "operator"])
}

pub const RECURRENCE_MIN_EVIDENCE: i64 = 3;

/// Load source row for copy (content/metadata/scope) before soft_close.
pub const LOAD_SOURCE_SQL: &str = "\
SELECT id, tenant_id, memory_type, content, metadata, \
  session_id, principal_id, agent_id, run_id, \
  source_event_id, confidence, created_at \
FROM memory_items \
WHERE id = $1::uuid \
  AND memory_type = $2::memory_type \
  AND created_at = $3::timestamptz \
  AND valid_until IS NULL \
LIMIT 1";

/// Soft-close original LIST partition row — never UPDATE memory_type.
pub const SOFT_CLOSE_SQL: &str = "\
UPDATE memory_items \
SET valid_until = now(), updated_at = now() \
WHERE id = $1::uuid \
  AND memory_type = $2::memory_type \
  AND created_at = $3::timestamptz \
  AND valid_until IS NULL \
RETURNING id, memory_type, created_at, valid_until";

/// Insert promoted row into target LIST partition with supersedes_id.
/// id DEFAULT gen_random_uuid(); content_tsv is GENERATED — omit from column list.
pub const INSERT_PROMOTED_SQL: &str = "\
INSERT INTO memory_items (\
  tenant_id, memory_type, content, metadata, \
  session_id, principal_id, agent_id, run_id, \
  source_event_id, supersedes_id, confidence, created_at, updated_at\
) VALUES (\
  $1::uuid, $2::memory_type, $3, $4::jsonb, \
  $5, $6, $7, $8, \
  $9::uuid, $10::uuid, $11, COALESCE($12::timestamptz, now()), now()\
) RETURNING id, memory_type, created_at, supersedes_id";

pub fn is_allowed_transition(from_type: &str, to_type: &str) -> bool {
    allowed_transitions().contains(format!("{from_type}->{to_type}").as_str())
}

#[derive(Debug, PartialEq, Eq)]
pub enum PromoteError {
    ItemIdentityRequired,
    TypesRequired,
    ReasonRequired,
    SimilarityOnlyForbidden,
    ReasonInvalid,
    TransitionNotAllowed,
    RecurrenceBelowThreshold,
}

impl PromoteError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ItemIdentityRequired => "item_identity_required",
            Self::TypesRequired => "types_required",
            Self::ReasonRequired => "reason_required",
            Self::SimilarityOnlyForbidden => "similarity_only_forbidden",
            Self::ReasonInvalid => "reason_invalid",
            Self::TransitionNotAllowed => "transition_not_allowed",
            Self::RecurrenceBelowThreshold => "recurrence_below_threshold",
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PromoteWriteError {
    #[error("tenant_id_required")]
    TenantIdRequired,
    #[error("{0}")]
    Plan(String),
    #[error("source_not_found")]
    SourceNotFound,
    #[error("soft_close_failed")]
    SoftCloseFailed,
    #[error("query_failed:{0}")]
    QueryFailed(String),
}

impl PromoteWriteError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TenantIdRequired => "tenant_id_required",
            Self::Plan(_) => "promote_plan_failed",
            Self::SourceNotFound => "source_not_found",
            Self::SoftCloseFailed => "soft_close_failed",
            Self::QueryFailed(_) => "promote_query_failed",
        }
    }

    pub fn status(&self) -> u16 {
        match self {
            Self::QueryFailed(_) => 500,
            Self::Plan(_) => 400,
            _ => 400,
        }
    }

    pub fn plan_code(&self) -> Option<&str> {
        match self {
            Self::Plan(c) => Some(c.as_str()),
            _ => None,
        }
    }
}

impl From<StoreError> for PromoteWriteError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::TenantIdRequired => Self::TenantIdRequired,
            StoreError::QueryFailed(s) => Self::QueryFailed(s),
            other => Self::QueryFailed(other.code().into()),
        }
    }
}

impl From<PromoteError> for PromoteWriteError {
    fn from(e: PromoteError) -> Self {
        Self::Plan(e.code().into())
    }
}

/// Plan soft_close + insert_promoted (never UPDATE memory_type in place).
pub fn plan_promotion(input: &Value) -> Result<Value, PromoteError> {
    let item_id = input.get("item_id").and_then(|v| v.as_str()).unwrap_or("");
    let created_at = input.get("created_at").and_then(|v| v.as_str()).unwrap_or("");
    if item_id.is_empty() || created_at.is_empty() {
        return Err(PromoteError::ItemIdentityRequired);
    }
    let from_type = input.get("from_type").and_then(|v| v.as_str()).unwrap_or("");
    let to_type = input.get("to_type").and_then(|v| v.as_str()).unwrap_or("");
    if from_type.is_empty() || to_type.is_empty() {
        return Err(PromoteError::TypesRequired);
    }
    let reason = input.get("reason").and_then(|v| v.as_str()).unwrap_or("");
    if reason.is_empty() {
        return Err(PromoteError::ReasonRequired);
    }
    if reason == "similarity_only" {
        return Err(PromoteError::SimilarityOnlyForbidden);
    }
    if !valid_reasons().contains(reason) {
        return Err(PromoteError::ReasonInvalid);
    }
    if !is_allowed_transition(from_type, to_type) {
        return Err(PromoteError::TransitionNotAllowed);
    }
    if reason == "recurrence" {
        let n = input
            .get("evidence_count")
            .and_then(|v| v.as_i64())
            .unwrap_or(0);
        if n < RECURRENCE_MIN_EVIDENCE {
            return Err(PromoteError::RecurrenceBelowThreshold);
        }
    }
    Ok(json!({
        "ok": true,
        "ops": [
            { "op": "soft_close", "item_id": item_id },
            {
                "op": "insert_promoted",
                "memory_type": to_type,
                "supersedes_id": item_id,
                "created_at": created_at,
                "reason": reason
            }
        ]
    }))
}

/// Apply soft_close + insert_promoted under tenant GUC in one transaction.
pub fn promote_once<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    input: &Value,
) -> Result<Value, PromoteWriteError> {
    let plan = plan_promotion(input)?;
    let item_id = input
        .get("item_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let created_at = input
        .get("created_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let from_type = input
        .get("from_type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let to_type = input
        .get("to_type")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let reason = input
        .get("reason")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    with_tenant_tx(client, tenant_id, |c| {
        let src_params = vec![json!(item_id), json!(from_type), json!(created_at)];
        let src_rows = c.query(LOAD_SOURCE_SQL, &src_params)?;
        let src = src_rows
            .first()
            .ok_or_else(|| StoreError::QueryFailed("source_not_found".into()))?;

        let close_rows = c.query(SOFT_CLOSE_SQL, &src_params)?;
        if close_rows.is_empty() {
            return Err(StoreError::QueryFailed("soft_close_failed".into()));
        }

        let content = src
            .get("content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut metadata = src.get("metadata").cloned().unwrap_or_else(|| json!({}));
        if let Some(obj) = metadata.as_object_mut() {
            obj.insert("promote_reason".into(), json!(reason));
        }
        let insert_params = vec![
            json!(tenant_id),
            json!(to_type),
            json!(content),
            metadata,
            src.get("session_id").cloned().unwrap_or(Value::Null),
            src.get("principal_id").cloned().unwrap_or(Value::Null),
            src.get("agent_id").cloned().unwrap_or(Value::Null),
            src.get("run_id").cloned().unwrap_or(Value::Null),
            src.get("source_event_id").cloned().unwrap_or(Value::Null),
            json!(item_id),
            src.get("confidence").cloned().unwrap_or(Value::Null),
            json!(created_at),
        ];
        let inserted = c.query(INSERT_PROMOTED_SQL, &insert_params)?;
        let new_id = inserted
            .first()
            .and_then(|r| r.get("id"))
            .cloned()
            .unwrap_or(Value::Null);

        Ok(json!({
            "status": "accepted",
            "plan": plan,
            "soft_closed": {
                "item_id": item_id,
                "memory_type": from_type,
                "created_at": created_at
            },
            "promoted": {
                "id": new_id,
                "memory_type": to_type,
                "supersedes_id": item_id,
                "created_at": created_at,
                "reason": reason
            }
        }))
    })
    .map_err(|e| match e {
        StoreError::QueryFailed(ref s) if s == "source_not_found" => {
            PromoteWriteError::SourceNotFound
        }
        StoreError::QueryFailed(ref s) if s == "soft_close_failed" => {
            PromoteWriteError::SoftCloseFailed
        }
        other => other.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::RecordingClient;

    #[test]
    fn transitions_and_similarity_forbidden() {
        assert!(is_allowed_transition("short_term", "episodic"));
        assert!(is_allowed_transition("episodic", "long_term"));
        assert!(is_allowed_transition("episodic", "semantic"));
        assert!(!is_allowed_transition("short_term", "long_term"));
        let err = plan_promotion(&json!({
            "from_type":"episodic","to_type":"long_term",
            "reason":"similarity_only","similarity":0.99,
            "item_id":"22222222-2222-2222-2222-222222222222",
            "created_at":"2026-10-01T00:00:00.000Z"
        }))
        .unwrap_err();
        assert_eq!(err.code(), "similarity_only_forbidden");
    }

    #[test]
    fn soft_close_insert_promoted() {
        let plan = plan_promotion(&json!({
            "from_type":"short_term","to_type":"episodic",
            "reason":"session_boundary",
            "item_id":"11111111-1111-1111-1111-111111111111",
            "created_at":"2026-11-01T00:00:00.000Z"
        }))
        .unwrap();
        assert_eq!(plan["ok"], true);
        assert_eq!(plan["ops"][0]["op"], "soft_close");
        assert_eq!(plan["ops"][1]["op"], "insert_promoted");
        assert_eq!(plan["ops"][1]["memory_type"], "episodic");
    }

    #[test]
    fn sql_contract_no_inplace_type_update() {
        assert!(SOFT_CLOSE_SQL.contains("UPDATE memory_items"));
        assert!(SOFT_CLOSE_SQL.contains("valid_until = now()"));
        // WHERE may filter memory_type; SET must not assign it.
        let set_clause = SOFT_CLOSE_SQL
            .split("WHERE")
            .next()
            .unwrap_or(SOFT_CLOSE_SQL);
        assert!(
            !set_clause.to_ascii_lowercase().contains("memory_type"),
            "SET must not touch memory_type"
        );
        assert!(INSERT_PROMOTED_SQL.contains("INSERT INTO memory_items"));
        assert!(INSERT_PROMOTED_SQL.contains("supersedes_id"));
        assert!(!INSERT_PROMOTED_SQL.contains("ON CONFLICT"));
        assert!(!INSERT_PROMOTED_SQL.contains("content_tsv"));
        assert!(!SOFT_CLOSE_SQL.contains("SELECT $1"));
        assert!(!INSERT_PROMOTED_SQL.contains("SELECT $1"));
        assert!(LOAD_SOURCE_SQL.contains("FROM memory_items"));
        assert!(LOAD_SOURCE_SQL.contains("valid_until IS NULL"));
    }

    #[test]
    fn promote_once_uses_guc_soft_close_insert() {
        let mut client = RecordingClient::default();
        let input = json!({
            "from_type":"short_term","to_type":"episodic",
            "reason":"session_boundary",
            "item_id":"11111111-1111-1111-1111-111111111111",
            "created_at":"2026-11-01T00:00:00.000Z"
        });
        let out = promote_once(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &input,
        )
        .unwrap();
        assert_eq!(out["status"], "accepted");
        assert_eq!(out["promoted"]["memory_type"], "episodic");
        assert_eq!(
            out["promoted"]["supersedes_id"],
            "11111111-1111-1111-1111-111111111111"
        );
        assert_eq!(client.calls[0].0, "BEGIN");
        assert!(client.calls[1].0.contains("set_config('app.tenant_id'"));
        assert!(client.calls[1].0.contains(", true)"));
        assert!(client.calls[2].0.contains("FROM memory_items"));
        assert!(client.calls[3].0.contains("UPDATE memory_items"));
        assert!(client.calls[3].0.contains("valid_until = now()"));
        let set_clause = client.calls[3].0.split("WHERE").next().unwrap_or("");
        assert!(!set_clause.to_ascii_lowercase().contains("memory_type"));
        assert!(client.calls[4].0.contains("INSERT INTO memory_items"));
        assert!(client.calls[4].0.contains("supersedes_id"));
        assert!(!client.calls[4].0.contains("ON CONFLICT"));
        assert_eq!(client.calls[5].0, "COMMIT");
    }

    #[test]
    fn promote_once_rejects_bad_reason_before_pg() {
        let mut client = RecordingClient::default();
        let err = promote_once(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &json!({
                "from_type":"episodic","to_type":"long_term",
                "reason":"similarity_only",
                "item_id":"11111111-1111-1111-1111-111111111111",
                "created_at":"2026-11-01T00:00:00.000Z"
            }),
        )
        .unwrap_err();
        assert_eq!(err.plan_code(), Some("similarity_only_forbidden"));
        assert!(client.calls.is_empty());
    }

    /// LOAD miss must surface as SourceNotFound (CronJob maps this to noop).
    #[test]
    fn promote_once_source_not_found() {
        struct EmptyLoadClient;
        impl PgClient for EmptyLoadClient {
            fn query(&mut self, sql: &str, _params: &[Value]) -> Result<Vec<Value>, StoreError> {
                let t = sql.trim();
                if t.eq_ignore_ascii_case("BEGIN")
                    || t.eq_ignore_ascii_case("COMMIT")
                    || t.eq_ignore_ascii_case("ROLLBACK")
                    || t.contains("set_config")
                {
                    return Ok(vec![]);
                }
                if sql.contains("FROM memory_items") && sql.contains("SELECT") {
                    return Ok(vec![]);
                }
                Err(StoreError::QueryFailed(format!("unexpected sql: {sql}")))
            }
        }
        let mut client = EmptyLoadClient;
        let err = promote_once(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &json!({
                "from_type":"short_term","to_type":"episodic",
                "reason":"session_boundary",
                "item_id":"00000000-0000-4000-8000-000000000001",
                "created_at":"2026-12-04T00:00:00.000Z"
            }),
        )
        .unwrap_err();
        assert_eq!(err, PromoteWriteError::SourceNotFound);
        assert_eq!(err.code(), "source_not_found");
        assert_eq!(err.status(), 400);
    }
}
