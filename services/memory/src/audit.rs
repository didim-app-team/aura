//! memory_audit INSERT in the same tenant TX as the write (ARCHITECTURE §1 #5 · §9.3).
//! Action list: DESIGN.md «memory_audit 기록». No original text, secrets, or vectors.

use crate::store::{PgClient, StoreError, StoreItem};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// `tenant_id` from the transaction-local GUC. Caller must already be inside `with_tenant_tx`.
pub const INSERT_AUDIT_SQL: &str = "\
INSERT INTO memory_audit (tenant_id, item_id, action, detail) \
VALUES (current_setting('app.tenant_id', true)::uuid, $1::uuid, $2, $3::jsonb)";

pub fn sha256_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn record<C: PgClient>(
    client: &mut C,
    item_id: Option<&str>,
    action: &str,
    detail: Value,
) -> Result<(), StoreError> {
    let id = match item_id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => json!(s),
        None => Value::Null,
    };
    client.query(INSERT_AUDIT_SQL, &[id, json!(action), detail])?;
    Ok(())
}

pub fn store_detail(item: &StoreItem, op: &str) -> Value {
    let content = item.content.clone().unwrap_or_default();
    let mut d = json!({
        "op": op,
        "memory_type": item.memory_type,
        "content_sha256": sha256_hex(&content),
        "content_len": content.len(),
    });
    let cref = item
        .content_ref
        .clone()
        .or_else(|| item.metadata.get("content_ref").cloned())
        .filter(|x| !x.is_null());
    if let Some(r) = cref {
        d["content_ref"] = r;
    }
    if let Some(s) = item.session_id.as_deref().filter(|s| !s.is_empty()) {
        d["session_id"] = json!(s);
    }
    d
}

pub fn record_store<C: PgClient>(client: &mut C, item: &StoreItem, op: &str) -> Result<(), StoreError> {
    record(client, Some(&item.id), "store", store_detail(item, op))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::RecordingClient;

    #[test]
    fn insert_sql_uses_local_guc_tenant() {
        assert!(INSERT_AUDIT_SQL.contains("INSERT INTO memory_audit"));
        assert!(INSERT_AUDIT_SQL.contains("current_setting('app.tenant_id', true)"));
        assert!(!INSERT_AUDIT_SQL.contains("set_config"));
    }

    #[test]
    fn record_does_not_put_original_text_in_params() {
        let mut c = RecordingClient::default();
        record(
            &mut c,
            Some("11111111-1111-1111-1111-111111111111"),
            "store",
            store_detail(
                &StoreItem {
                    id: "11111111-1111-1111-1111-111111111111".into(),
                    memory_type: "episodic".into(),
                    content: Some("secret original Tokyo trip".into()),
                    content_ref: None,
                    created_at: None,
                    session_id: Some("s".into()),
                    principal_id: None,
                    agent_id: None,
                    run_id: None,
                    source_event_id: None,
                    metadata: json!({}),
                },
                "upsert",
            ),
        )
        .unwrap();
        assert_eq!(c.calls.len(), 1);
        assert!(c.calls[0].0.contains("INSERT INTO memory_audit"));
        let blob = serde_json::to_string(&c.calls[0].1).unwrap();
        assert!(!blob.contains("secret original Tokyo trip"));
        assert!(!blob.contains("Tokyo"));
        assert!(blob.contains(&sha256_hex("secret original Tokyo trip")));
    }

    #[test]
    fn store_detail_keeps_content_ref_without_body() {
        let item = StoreItem::from_value(
            &json!({
                "id": "11111111-1111-1111-1111-111111111111",
                "memory_type": "long_term",
                "content_ref": {
                    "scheme": "s3",
                    "bucket": "aura-content",
                    "key": "tenants/t/refs/2026/11/x",
                    "enc": { "alg": "AES-256-GCM", "kid": "tenant:t:v1" }
                }
            }),
            None,
        )
        .unwrap();
        let d = store_detail(&item, "upsert");
        assert_eq!(d["content_ref"]["key"], "tenants/t/refs/2026/11/x");
        assert_eq!(d["content_len"], 0);
        assert!(d.get("content").is_none());
    }
}
