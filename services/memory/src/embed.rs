//! memory_embeddings INSERT/UPSERT via withTenantTx (ARCHITECTURE §6.2.1 · M2).
//!
//! Gateway vector is accepted as `embedding[]` (live Gateway HTTP = follow-up).
//! Live sqlx Pooler wiring is a follow-up; this module owns the write SQL and
//! active `model_key` / dims guard. Capture must call here — no SQL in capture.rs.

use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};
use thiserror::Error;

/// Idempotent upsert — UNIQUE (item_id, model_key). Parent column is undimensioned halfvec.
pub const UPSERT_MEMORY_EMBEDDING_SQL: &str = "\
INSERT INTO memory_embeddings (\
  item_id, tenant_id, memory_type, model, version, model_key, dims, embedding\
) VALUES (\
  $1::uuid, $2::uuid, $3::memory_type, $4, $5, $6, $7, $8::halfvec\
) ON CONFLICT (item_id, model_key) DO UPDATE SET \
  embedding = EXCLUDED.embedding, \
  dims = EXCLUDED.dims, \
  memory_type = EXCLUDED.memory_type, \
  model = EXCLUDED.model, \
  version = EXCLUDED.version\
RETURNING id, item_id, model_key, dims";

const EMBEDDABLE: &[&str] = &["episodic", "long_term", "semantic"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivePin {
    pub model: String,
    pub version: String,
    pub dims: usize,
    pub model_key: String,
}

impl ActivePin {
    pub fn from_env() -> Self {
        let model =
            std::env::var("AURA_EMBEDDING_MODEL").unwrap_or_else(|_| "BAAI/bge-m3".into());
        let version = std::env::var("AURA_EMBEDDING_VERSION").unwrap_or_else(|_| "1".into());
        let dims = std::env::var("AURA_EMBEDDING_DIMS")
            .ok()
            .and_then(|s| s.parse().ok())
            .unwrap_or(1024);
        Self {
            model_key: format!("{model}:{version}"),
            model,
            version,
            dims,
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum EmbedError {
    #[error("tenant_id_required")]
    TenantIdRequired,
    #[error("item_id_required")]
    ItemIdRequired,
    #[error("memory_type_required")]
    MemoryTypeRequired,
    #[error("memory_type_not_embeddable")]
    MemoryTypeNotEmbeddable,
    #[error("embedding_required")]
    EmbeddingRequired,
    #[error("embedding_dims_mismatch")]
    EmbeddingDimsMismatch,
    #[error("query_failed:{0}")]
    QueryFailed(String),
}

impl EmbedError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TenantIdRequired => "tenant_id_required",
            Self::ItemIdRequired => "item_id_required",
            Self::MemoryTypeRequired => "memory_type_required",
            Self::MemoryTypeNotEmbeddable => "memory_type_not_embeddable",
            Self::EmbeddingRequired => "embedding_required",
            Self::EmbeddingDimsMismatch => "embedding_dims_mismatch",
            Self::QueryFailed(_) => "embed_query_failed",
        }
    }

    pub fn status(&self) -> u16 {
        match self {
            Self::QueryFailed(_) => 500,
            _ => 400,
        }
    }
}

impl From<StoreError> for EmbedError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::TenantIdRequired => Self::TenantIdRequired,
            StoreError::QueryFailed(s) => Self::QueryFailed(s),
            other => Self::QueryFailed(other.code().into()),
        }
    }
}

#[derive(Debug, Clone)]
pub struct EmbedItem {
    pub item_id: String,
    pub memory_type: String,
    pub embedding: Vec<f64>,
}

impl EmbedItem {
    pub fn from_value(v: &Value, fallback_id: Option<&str>) -> Result<Self, EmbedError> {
        let memory_type = v
            .get("memory_type")
            .or_else(|| v.get("kind"))
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .to_string();
        if memory_type.is_empty() {
            return Err(EmbedError::MemoryTypeRequired);
        }
        if memory_type == "short_term" {
            // Caller should skip before parse; still reject if forced.
            return Err(EmbedError::MemoryTypeNotEmbeddable);
        }
        if !EMBEDDABLE.contains(&memory_type.as_str()) {
            return Err(EmbedError::MemoryTypeNotEmbeddable);
        }
        let item_id = v
            .get("item_id")
            .or_else(|| v.get("id"))
            .and_then(|x| x.as_str())
            .or(fallback_id)
            .unwrap_or("")
            .to_string();
        if item_id.is_empty() {
            return Err(EmbedError::ItemIdRequired);
        }
        let embedding = parse_embedding(v.get("embedding"))?;
        Ok(Self {
            item_id,
            memory_type,
            embedding,
        })
    }
}

fn parse_embedding(v: Option<&Value>) -> Result<Vec<f64>, EmbedError> {
    let Some(arr) = v.and_then(|x| x.as_array()) else {
        return Err(EmbedError::EmbeddingRequired);
    };
    if arr.is_empty() {
        return Err(EmbedError::EmbeddingRequired);
    }
    let mut out = Vec::with_capacity(arr.len());
    for x in arr {
        let n = x
            .as_f64()
            .or_else(|| x.as_i64().map(|i| i as f64))
            .or_else(|| x.as_u64().map(|u| u as f64))
            .ok_or(EmbedError::EmbeddingRequired)?;
        out.push(n);
    }
    Ok(out)
}

/// Format Gateway float vector as pgvector halfvec text literal.
pub fn halfvec_literal(embedding: &[f64]) -> String {
    let mut s = String::with_capacity(embedding.len() * 8 + 2);
    s.push('[');
    for (i, n) in embedding.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        // compact; avoid scientific noise for unit dims
        s.push_str(&format!("{n}"));
    }
    s.push(']');
    s
}

fn skipped_short_term(item_id: &str) -> Value {
    json!({
        "item_id": item_id,
        "memory_type": "short_term",
        "status": "skipped_short_term",
        "indexes": { "hnsw": false, "bm25": false }
    })
}

/// Upsert one memory_embeddings row under tenant GUC + active pin.
pub fn embed_once<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    item: &EmbedItem,
    pin: &ActivePin,
) -> Result<Value, EmbedError> {
    if item.embedding.len() != pin.dims {
        return Err(EmbedError::EmbeddingDimsMismatch);
    }
    with_tenant_tx(client, tenant_id, |c| {
        let params = vec![
            json!(item.item_id),
            json!(tenant_id),
            json!(item.memory_type),
            json!(pin.model),
            json!(pin.version),
            json!(pin.model_key),
            json!(pin.dims),
            json!(halfvec_literal(&item.embedding)),
        ];
        let rows = c.query(UPSERT_MEMORY_EMBEDDING_SQL, &params)?;
        Ok(json!({
            "item_id": item.item_id,
            "memory_type": item.memory_type,
            "status": "accepted",
            "model_key": pin.model_key,
            "dims": pin.dims,
            "via": "llm_gateway",
            "indexes": { "hnsw": true, "bm25": true },
            "id": rows.first().and_then(|r| r.get("id")).cloned().unwrap_or(Value::Null)
        }))
    })
    .map_err(EmbedError::from)
}

/// Process a batch: short_term → skip (no PG); others → UPSERT in one tenant tx.
pub fn embed_items<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    raw_items: &[Value],
    pin: &ActivePin,
    fallback_id: Option<&str>,
) -> Result<Vec<Value>, EmbedError> {
    let mut skip_only = Vec::new();
    let mut to_write: Vec<EmbedItem> = Vec::new();
    for v in raw_items {
        let kind = v
            .get("memory_type")
            .or_else(|| v.get("kind"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        let id = v
            .get("item_id")
            .or_else(|| v.get("id"))
            .and_then(|x| x.as_str())
            .or(fallback_id)
            .unwrap_or("")
            .to_string();
        if kind == "short_term" {
            skip_only.push(skipped_short_term(&id));
            continue;
        }
        to_write.push(EmbedItem::from_value(v, fallback_id)?);
    }
    if to_write.is_empty() {
        return Ok(skip_only);
    }
    // Validate dims before opening tx.
    for item in &to_write {
        if item.embedding.len() != pin.dims {
            return Err(EmbedError::EmbeddingDimsMismatch);
        }
    }
    let written = with_tenant_tx(client, tenant_id, |c| {
        let mut out = Vec::with_capacity(to_write.len());
        for item in &to_write {
            let params = vec![
                json!(item.item_id),
                json!(tenant_id),
                json!(item.memory_type),
                json!(pin.model),
                json!(pin.version),
                json!(pin.model_key),
                json!(pin.dims),
                json!(halfvec_literal(&item.embedding)),
            ];
            let rows = c.query(UPSERT_MEMORY_EMBEDDING_SQL, &params)?;
            out.push(json!({
                "item_id": item.item_id,
                "memory_type": item.memory_type,
                "status": "accepted",
                "model_key": pin.model_key,
                "dims": pin.dims,
                "via": "llm_gateway",
                "indexes": { "hnsw": true, "bm25": true },
                "id": rows.first().and_then(|r| r.get("id")).cloned().unwrap_or(Value::Null)
            }));
        }
        Ok(out)
    })
    .map_err(EmbedError::from)?;
    let mut out = skip_only;
    out.extend(written);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::RecordingClient;

    fn pin_dims3() -> ActivePin {
        ActivePin {
            model: "BAAI/bge-m3".into(),
            version: "1".into(),
            dims: 3,
            model_key: "BAAI/bge-m3:1".into(),
        }
    }

    #[test]
    fn upsert_sql_contract() {
        assert!(UPSERT_MEMORY_EMBEDDING_SQL.contains("INSERT INTO memory_embeddings"));
        assert!(UPSERT_MEMORY_EMBEDDING_SQL.contains("ON CONFLICT (item_id, model_key)"));
        assert!(UPSERT_MEMORY_EMBEDDING_SQL.contains("$8::halfvec"));
        assert!(!UPSERT_MEMORY_EMBEDDING_SQL.contains("SELECT $1"));
    }

    #[test]
    fn active_pin_defaults() {
        let p = ActivePin::from_env();
        assert_eq!(p.model, "BAAI/bge-m3");
        assert_eq!(p.version, "1");
        assert_eq!(p.dims, 1024);
        assert_eq!(p.model_key, "BAAI/bge-m3:1");
    }

    #[test]
    fn embed_once_uses_guc_then_upsert() {
        let mut client = RecordingClient::default();
        let pin = pin_dims3();
        let item = EmbedItem {
            item_id: "11111111-1111-1111-1111-111111111111".into(),
            memory_type: "episodic".into(),
            embedding: vec![0.1, 0.2, 0.3],
        };
        let out = embed_once(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &item,
            &pin,
        )
        .unwrap();
        assert_eq!(out["status"], "accepted");
        assert_eq!(out["model_key"], "BAAI/bge-m3:1");
        assert_eq!(out["dims"], 3);
        assert_eq!(client.calls[0].0, "BEGIN");
        assert!(client.calls[1].0.contains("set_config('app.tenant_id'"));
        assert!(client.calls[1].0.contains(", true)"));
        assert!(client.calls[2].0.contains("INSERT INTO memory_embeddings"));
        assert!(client.calls[2].0.contains("ON CONFLICT (item_id, model_key)"));
        assert_eq!(client.calls[2].1[7], json!("[0.1,0.2,0.3]"));
        assert_eq!(client.calls[3].0, "COMMIT");
    }

    #[test]
    fn idempotent_same_item_model_key_reupsert() {
        let mut client = RecordingClient::default();
        let pin = pin_dims3();
        let tenant = "22222222-2222-2222-2222-222222222222";
        let mut item = EmbedItem {
            item_id: "11111111-1111-1111-1111-111111111111".into(),
            memory_type: "semantic".into(),
            embedding: vec![1.0, 0.0, 0.0],
        };
        embed_once(&mut client, tenant, &item, &pin).unwrap();
        item.embedding = vec![0.0, 1.0, 0.0];
        embed_once(&mut client, tenant, &item, &pin).unwrap();
        let inserts: Vec<_> = client
            .calls
            .iter()
            .filter(|(s, _)| s.contains("INSERT INTO memory_embeddings"))
            .collect();
        assert_eq!(inserts.len(), 2);
        assert_eq!(inserts[0].1[5], json!("BAAI/bge-m3:1"));
        assert_eq!(inserts[1].1[7], json!("[0,1,0]"));
    }

    #[test]
    fn short_term_skips_without_pg() {
        let mut client = RecordingClient::default();
        let pin = pin_dims3();
        let out = embed_items(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &[json!({"id":"1","kind":"short_term","embedding":[0.1,0.2,0.3]})],
            &pin,
            None,
        )
        .unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["status"], "skipped_short_term");
        assert!(client.calls.is_empty());
    }

    #[test]
    fn dims_mismatch_rejected() {
        let mut client = RecordingClient::default();
        let pin = pin_dims3();
        let item = EmbedItem {
            item_id: "11111111-1111-1111-1111-111111111111".into(),
            memory_type: "long_term".into(),
            embedding: vec![0.1, 0.2],
        };
        let err = embed_once(&mut client, "t", &item, &pin).unwrap_err();
        assert_eq!(err, EmbedError::EmbeddingDimsMismatch);
        assert!(client.calls.is_empty());
    }

    #[test]
    fn halfvec_literal_format() {
        assert_eq!(halfvec_literal(&[0.1, -0.5, 2.0]), "[0.1,-0.5,2]");
    }
}
