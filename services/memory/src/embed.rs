//! Vectors of durable memory: `memory_items` → LLM Gateway → `memory_embeddings`
//! (ARCHITECTURE §6.2.1 · deploy/docs/memory-embedding.md).
//!
//! One path for both callers: capture passes the rows it just saved, the CronJob passes none and gets
//! every row without an up-to-date vector. A capture whose embedding failed is repaired by the CronJob.

use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};
use std::time::Duration;
use thiserror::Error;

/// Inputs per Gateway call (its limit).
const BATCH: usize = 64;
/// bge-m3 reads 8192 tokens and refuses more. Korean and English stay below one token per character.
const MAX_INPUT_CHARS: usize = 8000;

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

#[derive(Debug, Error)]
pub enum EmbedError {
    /// This text can never be embedded; retrying is useless.
    #[error("embedding_input_rejected")]
    Rejected,
    #[error("embedding_unavailable:{0}")]
    Unavailable(String),
    #[error("{0}")]
    Store(#[from] StoreError),
}

pub trait Embedder {
    /// One vector per text, in order, each with the pin's dimensions.
    fn embed(&self, tenant_id: &str, pin: &ActivePin, texts: &[String]) -> Result<Vec<Vec<f64>>, EmbedError>;
}

/// Blocking HTTP inside the capture/recall runtime: tell tokio, so other requests keep running.
pub fn blocking<T>(call: impl FnOnce() -> T) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(h) if h.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => tokio::task::block_in_place(call),
        _ => call(),
    }
}

#[derive(Debug, Clone)]
pub struct GatewayEmbedder {
    pub base_url: String,
    pub timeout: Duration,
}

impl GatewayEmbedder {
    /// `None` when `AURA_LLM_GATEWAY_URL` is unset: memory then works without vectors.
    pub fn from_env(timeout: Duration) -> Option<Self> {
        let base = std::env::var("AURA_LLM_GATEWAY_URL").ok()?;
        let base = base.trim().trim_end_matches('/');
        (!base.is_empty()).then(|| Self { base_url: base.to_string(), timeout })
    }
}

impl Embedder for GatewayEmbedder {
    fn embed(&self, tenant_id: &str, pin: &ActivePin, texts: &[String]) -> Result<Vec<Vec<f64>>, EmbedError> {
        let down = |e: String| EmbedError::Unavailable(e);
        let reply: Value = blocking(|| {
            match ureq::post(&format!("{}/v1/embeddings", self.base_url))
                .timeout(self.timeout)
                .set("x-aura-tenant-id", tenant_id)
                .send_json(json!({"model": pin.model, "input": texts}))
            {
                Ok(r) => r.into_json().map_err(|e| down(e.to_string())),
                Err(ureq::Error::Status(422, _)) => Err(EmbedError::Rejected),
                Err(e) => Err(down(e.to_string())),
            }
        })?;
        parse_reply(&reply, pin.dims, texts.len()).ok_or_else(|| down("bad_reply".into()))
    }
}

fn parse_reply(reply: &Value, dims: usize, want: usize) -> Option<Vec<Vec<f64>>> {
    let data = reply.get("data")?.as_array()?;
    let out: Vec<Vec<f64>> = data
        .iter()
        .enumerate()
        .map(|(i, d)| {
            let v: Vec<f64> = d.get("embedding")?.as_array()?.iter().map(Value::as_f64).collect::<Option<_>>()?;
            // Cosine distance to a zero vector is not a number.
            (d.get("index")?.as_u64()? == i as u64 && v.len() == dims && v.iter().any(|x| *x != 0.0)).then_some(v)
        })
        .collect::<Option<_>>()?;
    (out.len() == want).then_some(out)
}

pub fn halfvec_literal(embedding: &[f64]) -> String {
    let parts: Vec<String> = embedding.iter().map(|n| n.to_string()).collect();
    format!("[{}]", parts.join(","))
}

pub fn clip(text: &str) -> String {
    text.chars().take(MAX_INPUT_CHARS).collect()
}

/// Rows whose current text has no vector of this model. An id can have several `episodic` rows from
/// older versions of capture: only the newest one counts.
/// A vector's `created_at` is the `updated_at` of the row it was made from, so "current" is an equality:
/// comparing clocks would miss a change whose transaction began before the embedding and ended after it.
/// `$2` = only these ids, or NULL for all · `$3` = continue after this id.
const PENDING_SQL: &str = "\
SELECT i.id::text AS id, i.memory_type::text AS memory_type, i.created_at, i.content, md5(i.content) AS hash \
FROM (SELECT DISTINCT ON (m.id) m.id, m.memory_type, m.created_at, m.updated_at, m.content \
  FROM memory_items m \
  WHERE m.memory_type IN ('episodic', 'long_term', 'semantic') \
    AND m.valid_until IS NULL AND btrim(m.content) <> '' \
    AND (m.memory_type <> 'episodic' OR m.created_at > now() - interval '24 months') \
    AND ($2::jsonb IS NULL OR m.id IN (SELECT jsonb_array_elements_text($2::jsonb)::uuid)) \
    AND m.id > $3::uuid \
  ORDER BY m.id, m.created_at DESC) i \
WHERE NOT EXISTS (SELECT 1 FROM memory_embeddings e \
  WHERE e.item_id = i.id AND e.model_key = $1 AND e.created_at = i.updated_at) \
ORDER BY i.id LIMIT 64";

/// Saves only while the row still exists with the text that was embedded. The row lock makes a
/// concurrent erase or update wait or win; a vector of deleted text can never be left behind.
const UPSERT_SQL: &str = "\
INSERT INTO memory_embeddings (item_id, tenant_id, memory_type, model, version, model_key, dims, embedding, created_at) \
SELECT s.id, s.tenant_id, s.memory_type, $5, $6, $7, $8::int, $9::halfvec, s.updated_at FROM (\
  SELECT i.id, i.tenant_id, i.memory_type, i.updated_at FROM memory_items i \
  WHERE i.id = $1::uuid AND i.memory_type = $2::memory_type AND i.created_at = $3::timestamptz \
    AND i.valid_until IS NULL AND md5(i.content) = $4 FOR SHARE) s \
ON CONFLICT (item_id, model_key) DO UPDATE SET embedding = EXCLUDED.embedding, dims = EXCLUDED.dims, \
  memory_type = EXCLUDED.memory_type, created_at = EXCLUDED.created_at \
RETURNING item_id";

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub embedded: usize,
    /// Changed or deleted while the vector was being made.
    pub changed: usize,
    /// Item ids whose text the model refuses.
    pub rejected: Vec<String>,
}

fn text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn pending<C: PgClient>(c: &mut C, tenant: &str, pin: &ActivePin, ids: Option<&[String]>, after: &str) -> Result<Vec<Value>, StoreError> {
    let ids = ids.map_or(Value::Null, |i| json!(i));
    with_tenant_tx(c, tenant, |c| c.query(PENDING_SQL, &[json!(pin.model_key), ids, json!(after)]))
}

fn embed_rows<C: PgClient>(
    c: &mut C,
    embedder: &dyn Embedder,
    tenant: &str,
    pin: &ActivePin,
    rows: &[Value],
    out: &mut Outcome,
) -> Result<(), EmbedError> {
    let texts: Vec<String> = rows.iter().map(|r| clip(text(r, "content"))).collect();
    let vectors = match embedder.embed(tenant, pin, &texts) {
        Ok(v) => v,
        // One bad text refuses the whole call: find it, keep the others.
        Err(EmbedError::Rejected) if rows.len() > 1 => {
            let (a, b) = rows.split_at(rows.len() / 2);
            embed_rows(c, embedder, tenant, pin, a, out)?;
            return embed_rows(c, embedder, tenant, pin, b, out);
        }
        Err(EmbedError::Rejected) => {
            out.rejected.extend(rows.iter().map(|r| text(r, "id").to_string()));
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    let saved = with_tenant_tx(c, tenant, |c| {
        let mut saved = 0;
        for (r, v) in rows.iter().zip(&vectors) {
            let params = [
                r["id"].clone(),
                r["memory_type"].clone(),
                r["created_at"].clone(),
                r["hash"].clone(),
                json!(pin.model),
                json!(pin.version),
                json!(pin.model_key),
                json!(pin.dims),
                json!(halfvec_literal(v)),
            ];
            let n = c.query(UPSERT_SQL, &params)?.len();
            if n > 0 {
                crate::audit::record(
                    c,
                    r["id"].as_str(),
                    "embed",
                    json!({
                        "model_key": pin.model_key,
                        "dims": pin.dims,
                        "memory_type": r["memory_type"],
                    }),
                )?;
            }
            saved += n;
        }
        Ok(saved)
    })?;
    out.embedded += saved;
    out.changed += rows.len() - saved;
    Ok(())
}

/// Embed what is missing: the given items, or everything of the tenant.
pub fn embed_pending<C: PgClient>(
    c: &mut C,
    embedder: &dyn Embedder,
    tenant: &str,
    pin: &ActivePin,
    ids: Option<&[String]>,
) -> Result<Outcome, EmbedError> {
    let mut out = Outcome::default();
    let mut after = uuid::Uuid::nil().to_string();
    loop {
        let rows = pending(c, tenant, pin, ids, &after)?;
        let Some(last) = rows.last() else { return Ok(out) };
        after = text(last, "id").to_string();
        embed_rows(c, embedder, tenant, pin, &rows, &mut out)?;
        if rows.len() < BATCH {
            return Ok(out);
        }
    }
}

/// After capture saved its rows. Never fails the capture: repeating it would only repeat the LLM calls,
/// and the CronJob embeds what is missing here.
pub fn embed_captured<C: PgClient>(c: &mut C, embedder: Option<&dyn Embedder>, tenant: &str, items: &[Value]) -> Value {
    let Some(embedder) = embedder else {
        return json!({"status": "not_configured"});
    };
    let ids: Vec<String> = items
        .iter()
        .filter(|i| !crate::should_skip_embed(text(i, "memory_type")))
        .map(|i| text(i, "id").to_string())
        .filter(|id| !id.is_empty())
        .collect();
    if ids.is_empty() {
        return json!({"status": "done", "embedded": 0});
    }
    match embed_pending(c, embedder, tenant, &ActivePin::from_env(), Some(&ids)) {
        Ok(o) => json!({"status": "done", "embedded": o.embedded}),
        Err(e) => {
            eprintln!("capture: {} item(s) left for the embed job: {e}", ids.len());
            json!({"status": "deferred"})
        }
    }
}

#[derive(Debug, Default)]
pub struct Report {
    pub dry_run: bool,
    pub tenants: usize,
    pub pending: i64,
    pub total: Outcome,
    pub failed: Vec<Value>,
}

impl Report {
    pub fn to_json(&self) -> Value {
        json!({
            "dry_run": self.dry_run,
            "tenants": self.tenants,
            "would_embed": if self.dry_run { self.pending } else { 0 },
            "embedded": self.total.embedded,
            "changed": self.total.changed,
            "rejected": self.total.rejected,
            "failed": self.failed,
        })
    }
}

/// Tables that hold embeddable rows. Row security is on the parent only; a leaf that has it as well
/// would hide rows and look like "nothing to do".
const LEAVES_SQL: &str = "\
SELECT c.oid::regclass::text AS name, c.relrowsecurity AS rls \
FROM pg_partition_tree('memory_items'::regclass) t JOIN pg_class c ON c.oid = t.relid \
WHERE t.isleaf AND c.oid NOT IN (SELECT relid FROM pg_partition_tree('memory_items_short_term'::regclass)) ORDER BY 1";

fn tenants<C: PgClient>(c: &mut C) -> Result<Vec<String>, StoreError> {
    let leaves = c.query(LEAVES_SQL, &[])?;
    if leaves.is_empty() || leaves.iter().any(|l| l["rls"] != false) {
        return Err(StoreError::QueryFailed("rows_hidden_by_rls".into()));
    }
    let parts: Vec<String> = leaves.iter().map(|l| format!("SELECT tenant_id FROM {}", text(l, "name"))).collect();
    let rows = c.query(&format!("SELECT tenant_id::text AS t FROM ({}) s GROUP BY 1 ORDER BY 1", parts.join(" UNION ALL ")), &[])?;
    Ok(rows.iter().map(|r| text(r, "t").to_string()).collect())
}

/// Every tenant's missing vectors. One tenant's failure does not stop the others.
pub fn run_embed<C: PgClient>(c: &mut C, embedder: &dyn Embedder, pin: &ActivePin, dry_run: bool) -> Result<Report, StoreError> {
    let mut report = Report { dry_run, ..Report::default() };
    for tenant in tenants(c)? {
        report.tenants += 1;
        if dry_run {
            let sql = format!("SELECT count(*) AS n FROM ({}) p", PENDING_SQL.trim_end_matches(" LIMIT 64"));
            let params = [json!(pin.model_key), Value::Null, json!(uuid::Uuid::nil())];
            let rows = with_tenant_tx(c, &tenant, |c| c.query(&sql, &params))?;
            report.pending += rows.first().and_then(|r| r["n"].as_i64()).unwrap_or(0);
            continue;
        }
        match embed_pending(c, embedder, &tenant, pin, None) {
            Ok(o) => {
                report.total.embedded += o.embedded;
                report.total.changed += o.changed;
                report.total.rejected.extend(o.rejected);
            }
            Err(e) => report.failed.push(json!({"tenant_id": tenant, "error": e.to_string()})),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Refuses any call that contains "bad"; counts calls.
    #[derive(Default)]
    struct Fake(RefCell<Vec<usize>>);
    impl Embedder for Fake {
        fn embed(&self, _: &str, pin: &ActivePin, texts: &[String]) -> Result<Vec<Vec<f64>>, EmbedError> {
            self.0.borrow_mut().push(texts.len());
            if texts.iter().any(|t| t == "bad") {
                return Err(EmbedError::Rejected);
            }
            Ok(vec![vec![1.0; pin.dims]; texts.len()])
        }
    }
    struct Down;
    impl Embedder for Down {
        fn embed(&self, _: &str, _: &ActivePin, _: &[String]) -> Result<Vec<Vec<f64>>, EmbedError> {
            Err(EmbedError::Unavailable("x".into()))
        }
    }

    #[derive(Default)]
    struct Pg {
        rows: Vec<Value>,
        saved: Vec<String>,
        audits: usize,
    }
    impl PgClient for Pg {
        fn query(&mut self, sql: &str, p: &[Value]) -> Result<Vec<Value>, StoreError> {
            if sql.contains("DISTINCT ON") {
                let after = p[2].as_str().unwrap().to_string();
                return Ok(self.rows.iter().filter(|r| text(r, "id") > after.as_str()).take(BATCH).cloned().collect());
            }
            if sql.contains("INSERT INTO memory_embeddings") {
                self.saved.push(p[0].as_str().unwrap().into());
                return Ok(vec![json!({})]);
            }
            if sql.contains("INSERT INTO memory_audit") {
                self.audits += 1;
                assert_eq!(p[1], json!("embed"));
                let blob = serde_json::to_string(p).unwrap();
                assert!(!blob.contains("ok") && !blob.contains("bad"));
                return Ok(vec![]);
            }
            Ok(vec![])
        }
    }
    fn rows(n: usize, bad: &[usize]) -> Vec<Value> {
        (1..=n)
            .map(|i| json!({"id": format!("00000000-0000-7000-8000-{i:012}"), "content": if bad.contains(&i) { "bad" } else { "ok" }}))
            .collect()
    }
    fn pin() -> ActivePin {
        ActivePin { model: "m".into(), version: "1".into(), dims: 2, model_key: "m:1".into() }
    }

    #[test]
    fn pages_until_done_and_isolates_refused_texts() {
        let (mut pg, f) = (Pg { rows: rows(130, &[3, 70]), ..Pg::default() }, Fake::default());
        let out = embed_pending(&mut pg, &f, "t", &pin(), None).unwrap();
        assert_eq!((out.embedded, out.changed, out.rejected.len()), (128, 0, 2));
        assert_eq!(pg.saved.len(), 128);
        assert!(f.0.borrow().iter().all(|n| *n <= BATCH));
        assert_eq!(pg.audits, 128);
    }

    #[test]
    fn capture_is_never_failed_by_the_gateway() {
        let mut pg = Pg { rows: rows(1, &[]), ..Pg::default() };
        let items = [json!({"id": "a", "memory_type": "episodic"})];
        assert_eq!(embed_captured(&mut pg, Some(&Down), "t", &items)["status"], "deferred");
        assert_eq!(embed_captured(&mut pg, None, "t", &items)["status"], "not_configured");
        let f = Fake::default();
        let short = [json!({"id": "a", "memory_type": "short_term"})];
        assert_eq!(embed_captured(&mut pg, Some(&f), "t", &short), json!({"status": "done", "embedded": 0}));
        assert!(f.0.borrow().is_empty(), "short_term is never embedded");
    }

    #[test]
    fn gateway_reply_must_match_the_request_exactly() {
        let d = |i: u64, v: Value| json!({"index": i, "embedding": v});
        let ok = json!({"data": [d(0, json!([1, 0])), d(1, json!([0, 1]))]});
        assert_eq!(parse_reply(&ok, 2, 2).unwrap(), [[1.0, 0.0], [0.0, 1.0]]);
        assert!(parse_reply(&ok, 3, 2).is_none(), "other dimensions");
        assert!(parse_reply(&ok, 2, 3).is_none(), "one missing");
        assert!(parse_reply(&json!({"data": [d(1, json!([1, 0]))]}), 2, 1).is_none());
        assert!(parse_reply(&json!({"data": [d(0, json!([0, 0]))]}), 2, 1).is_none(), "zero vector");
    }

    #[test]
    fn limits_in_sql_follow_the_policy() {
        assert!(PENDING_SQL.ends_with(&format!("LIMIT {BATCH}")));
        assert!(PENDING_SQL.contains(&format!("interval '{} months'", crate::ttl::EPISODIC_HOT_MONTHS)));
        assert_eq!(clip(&"가".repeat(9000)).chars().count(), MAX_INPUT_CHARS);
    }
}
