//! Live recall: session short_term block + principal-scoped BM25 and vector search over
//! episodic/long_term/semantic, plus their 1–2 hop graph neighbours, merged by rank (RRF).

use crate::chat_history::may_use_session;
use crate::embed::{clip, halfvec_literal, ActivePin, Embedder, GatewayEmbedder};
use crate::graph_walk::{graph_candidates, GRAPH_RRF_WEIGHT};
use crate::sqlx_client::OpenClient;
use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

pub const SHORT_TERM_LIMIT: i64 = 4;
pub const DEFAULT_TOP_K: usize = 12;
pub const MAX_TOP_K: usize = 50;
const MAX_QUERY_TERMS: usize = 8;
/// RRF constant (DESIGN «fuse» k=60).
const RRF_K: f64 = 60.0;
/// Nearest is not the same as related: bge-m3 gives unrelated Korean sentences up to about 0.45.
/// Measured in deploy/docs/memory-embedding.md; belongs to the model, so re-measure with a new one.
const MIN_SIMILARITY: f64 = 0.45;
/// Vector candidates before the floor and duplicates are taken out.
const VECTOR_LIMIT: i64 = 50;
/// The caller waits at most 5 s for the whole recall. Without a vector it still gets BM25.
const EMBED_TIMEOUT: Duration = Duration::from_secs(1);

/// Session-scoped recent short_term block (no query filter · RLS via tenant GUC). A session scope never
/// includes rows of another user, here and below.
/// Hot window = `ttl::SHORT_TERM_HOT_DAYS`: the monthly partition is dropped only 14 days after the
/// month ends, so rows up to ~45 days old still exist and must be filtered here.
const RECALL_SHORT_TERM_SQL: &str = r#"
SELECT i.id::text AS id,
       i.memory_type::text AS memory_type,
       i.content,
       i.session_id,
       i.created_at
  FROM memory_items i
 WHERE i.memory_type = 'short_term'
   AND i.valid_until IS NULL
   AND i.created_at > now() - interval '14 days'
   AND i.session_id = $1
   AND (i.principal_id IS NULL OR i.principal_id = $3)
   AND (i.session_id IS NULL OR NOT EXISTS (
     SELECT 1 FROM memory_chat_sessions m
     WHERE m.session_id = i.session_id
       AND EXISTS (
         SELECT 1 FROM source_meta src
         WHERE src.kind = 'agent'
           AND src.name = m.agent_name
           AND src.version = m.agent_version
           AND (
             src.ephemeral = true
             OR COALESCE((
               SELECT min(msg.created_at) FROM memory_chat_messages msg
               WHERE msg.session_id = m.session_id
             ), m.updated_at) < (
               SELECT min(aud.at) FROM control_audit aud
               WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text
             )
           )
       )
   ))
 ORDER BY i.created_at DESC
 LIMIT $2
"#;

/// BM25-ish (`ts_rank_cd`) over durable types: the principal's (any session) and the session's nameless.
/// `episodic` ends at `ttl::EPISODIC_HOT_MONTHS` by the row's own age: what the agent remembers must
/// not depend on whether the archive job has already run.
const RECALL_BM25_SQL: &str = r#"
SELECT i.id::text AS id,
       i.memory_type::text AS memory_type,
       i.content,
       i.session_id,
       i.created_at
  FROM memory_items i,
       (SELECT to_tsquery('simple', $1) AS tsq) q
 WHERE i.memory_type IN ('episodic', 'long_term', 'semantic')
   AND i.valid_until IS NULL
   AND (i.memory_type <> 'episodic' OR i.created_at > now() - interval '24 months')
   AND i.content_tsv @@ q.tsq
   AND (
         ($2::text IS NOT NULL AND i.principal_id = $2)
      OR ($3::text IS NOT NULL AND i.session_id = $3 AND i.principal_id IS NULL)
       )
   AND (i.session_id IS NULL OR NOT EXISTS (
     SELECT 1 FROM memory_chat_sessions m
     WHERE m.session_id = i.session_id
       AND EXISTS (
         SELECT 1 FROM source_meta src
         WHERE src.kind = 'agent'
           AND src.name = m.agent_name
           AND src.version = m.agent_version
           AND (
             src.ephemeral = true
             OR COALESCE((
               SELECT min(msg.created_at) FROM memory_chat_messages msg
               WHERE msg.session_id = m.session_id
             ), m.updated_at) < (
               SELECT min(aud.at) FROM control_audit aud
               WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text
             )
           )
       )
   ))
 ORDER BY ts_rank_cd(i.content_tsv, q.tsq) DESC, i.created_at DESC
 LIMIT $4
"#;

/// Index settings of memory-embed-guard-iterative-scan.md; `true` = this transaction only.
const VECTOR_SETTINGS_SQL: &str = "\
SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true), \
  set_config('hnsw.ef_search', '40', true), set_config('hnsw.max_scan_tuples', '20000', true)";

/// Nearest vectors of the active model within the same scope as BM25. All filters are inside the
/// query, so the index scan goes on until it has enough rows of this user. An id can have several
/// `episodic` rows (from older versions of capture); its vector belongs to the newest.
/// `dims` must be a literal: it is part of the index expression.
fn vector_sql(dims: usize) -> String {
    format!(
        r#"
SELECT i.id::text AS id, i.memory_type::text AS memory_type, i.content, i.session_id, i.created_at,
       (1 - (e.embedding::halfvec({dims}) <=> $1::halfvec({dims})))::float8 AS similarity
  FROM memory_embeddings e
  JOIN memory_items i ON i.id = e.item_id AND i.memory_type = e.memory_type
 WHERE e.model_key = $2 AND e.tenant_id = $3::uuid AND i.tenant_id = $3::uuid
   AND i.valid_until IS NULL
   AND (i.memory_type <> 'episodic' OR i.created_at > now() - interval '24 months')
   AND (
         ($4::text IS NOT NULL AND i.principal_id = $4)
      OR ($5::text IS NOT NULL AND i.session_id = $5 AND i.principal_id IS NULL)
       )
   AND (i.session_id IS NULL OR NOT EXISTS (
     SELECT 1 FROM memory_chat_sessions m
     WHERE m.session_id = i.session_id
       AND EXISTS (
         SELECT 1 FROM source_meta src
         WHERE src.kind = 'agent'
           AND src.name = m.agent_name
           AND src.version = m.agent_version
           AND (
             src.ephemeral = true
             OR COALESCE((
               SELECT min(msg.created_at) FROM memory_chat_messages msg
               WHERE msg.session_id = m.session_id
             ), m.updated_at) < (
               SELECT min(aud.at) FROM control_audit aud
               WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text
             )
           )
       )
   ))
 ORDER BY e.embedding::halfvec({dims}) <=> $1::halfvec({dims})
 LIMIT {VECTOR_LIMIT}
"#
    )
}

/// Korean particles / endings stripped once from a token tail (longest first).
const HANGUL_SUFFIXES: &[&str] = &[
    "에서는", "으로는", "이라고", "에게서", "이라는", "에서", "에게", "으로", "까지", "부터",
    "처럼", "보다", "하고", "이랑", "이나", "이고", "이며", "라고", "라는", "하는", "했던",
    "한테", "은", "는", "이", "가", "을", "를", "에", "의", "도", "로", "와", "과", "랑",
    "만", "야", "요", "고", "지", "죠", "다", "해",
];

const STOPWORDS: &[&str] = &[
    "내가", "나는", "제가", "저는", "너는", "니가", "우리", "뭐", "뭐야", "뭐라고", "무엇",
    "무엇이", "했지", "했어", "했나", "알려줘", "말해줘", "기억", "기억해", "기억해줘", "있어",
    "그거", "이거", "저거", "어떤", "어디", "언제", "누구", "아까", "혹시",
    "the", "an", "is", "are", "was", "were", "do", "did", "does", "you", "me", "my", "what",
    "who", "when", "where", "how", "to", "of", "and", "or", "in", "on", "for", "it", "that",
    "this", "remember", "tell",
];

#[derive(Debug, Clone, Copy)]
pub struct RecallRequest<'a> {
    pub tenant_id: &'a str,
    pub session_id: Option<&'a str>,
    pub principal_id: Option<&'a str>,
    pub query: &'a str,
    pub top_k: usize,
}

/// Owned recall params parsed from a flat body or an envelope (`payload.*`).
#[derive(Debug, Clone, PartialEq)]
pub struct RecallParams {
    pub tenant_id: String,
    pub session_id: Option<String>,
    pub principal_id: Option<String>,
    pub query: String,
    pub top_k: usize,
}

impl RecallParams {
    pub fn as_request(&self) -> RecallRequest<'_> {
        RecallRequest {
            tenant_id: &self.tenant_id,
            session_id: self.session_id.as_deref(),
            principal_id: self.principal_id.as_deref(),
            query: &self.query,
            top_k: self.top_k,
        }
    }
}

/// Err = error code (`tenant_id_and_query_required`).
pub fn parse_recall_params(v: &Value) -> Result<RecallParams, &'static str> {
    const ERR: &str = "tenant_id_and_query_required";
    let field = |key: &str| -> Option<&Value> {
        v.get("payload")
            .and_then(|p| p.get(key))
            .filter(|x| !x.is_null())
            .or_else(|| v.get(key).filter(|x| !x.is_null()))
    };
    let text = |key: &str| -> Option<String> {
        field(key)
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let tenant_id = text("tenant_id").ok_or(ERR)?;
    let query = field("query")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let session_id = text("session_id");
    let principal_id = text("principal_id").or_else(|| {
        field("principal")
            .and_then(|p| p.get("id"))
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    });
    let top_k = field("top_k")
        .and_then(|x| x.as_u64())
        .map(|n| (n as usize).clamp(1, MAX_TOP_K))
        .unwrap_or(DEFAULT_TOP_K);
    if query.trim().is_empty() && session_id.is_none() {
        return Err(ERR);
    }
    Ok(RecallParams {
        tenant_id,
        session_id,
        principal_id,
        query,
        top_k,
    })
}

fn is_hangul(c: char) -> bool {
    ('\u{AC00}'..='\u{D7A3}').contains(&c)
}

/// Lowercase alphanumerics only — comparison key for echo / duplicate checks.
fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Strip one particle/ending when at least 2 chars remain (`포도` stays `포도`).
fn stem(token: &str) -> String {
    if !token.chars().any(is_hangul) {
        return token.to_string();
    }
    for suf in HANGUL_SUFFIXES {
        if let Some(rest) = token.strip_suffix(suf) {
            if rest.chars().count() >= 2 {
                return rest.to_string();
            }
        }
    }
    token.to_string()
}

/// Comparison key that folds capture's `Title: Title` and `Session notes …` shapes.
fn dedupe_key(content: &str) -> String {
    let body = match content.split_once(": ") {
        Some((a, b)) if norm(a) == norm(b) => a,
        _ => content,
    };
    let k = norm(body);
    k.strip_prefix("sessionnotes").map(str::to_string).unwrap_or(k)
}

/// Prefix-OR tsquery from free text (`'a':* | 'b':*`), or None when no usable term.
pub fn build_tsquery(query: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    for raw in query.split(|c: char| !c.is_alphanumeric()) {
        if raw.is_empty() {
            continue;
        }
        let token = raw.to_lowercase();
        if STOPWORDS.contains(&token.as_str()) {
            continue;
        }
        let t = stem(&token);
        if t.chars().count() < 2 || STOPWORDS.contains(&t.as_str()) || terms.contains(&t) {
            continue;
        }
        terms.push(t);
        if terms.len() == MAX_QUERY_TERMS {
            break;
        }
    }
    if terms.is_empty() {
        return None;
    }
    // Terms are alphanumeric only, so quoting cannot break out of the tsquery literal.
    Some(
        terms
            .iter()
            .map(|t| format!("'{t}':*"))
            .collect::<Vec<_>>()
            .join(" | "),
    )
}

/// True when `content` only repeats `query` (`Q` · `Q: Q` · `Session notes Q`).
pub fn is_query_echo(content: &str, query: &str) -> bool {
    let nq = norm(query);
    if nq.is_empty() {
        return false;
    }
    let rest = norm(content).replace(&nq, "");
    rest.is_empty() || rest == "sessionnotes"
}

fn nonblank(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|s| !s.is_empty())
}

/// Vector of the question, when there is something to ask and someone to ask it for.
fn query_vector(req: &RecallRequest<'_>, pin: &ActivePin, embedder: &dyn Embedder) -> Result<Option<Vec<f64>>, String> {
    let scoped = nonblank(req.session_id).is_some() || nonblank(req.principal_id).is_some();
    let Some(query) = nonblank(Some(req.query)).filter(|_| scoped) else {
        return Ok(None);
    };
    let v = embedder.embed(req.tenant_id, pin, &[clip(query)]).map_err(|e| e.to_string())?;
    Ok(v.into_iter().next())
}

fn search_vectors<C: PgClient>(
    client: &mut C,
    req: &RecallRequest<'_>,
    pin: &ActivePin,
    vector: &[f64],
) -> Result<Vec<Value>, StoreError> {
    let params = [
        json!(halfvec_literal(vector)),
        json!(pin.model_key),
        json!(req.tenant_id),
        json!(nonblank(req.principal_id)),
        json!(nonblank(req.session_id)),
    ];
    let mut rows = with_tenant_tx(client, req.tenant_id, |c| {
        c.query(VECTOR_SETTINGS_SQL, &[])?;
        c.query(&vector_sql(pin.dims), &params)
    })?;
    let similarity = |r: &Value| r["similarity"].as_f64().unwrap_or(0.0);
    let newest = |r: &Value| r["created_at"].as_str().unwrap_or("").to_string();
    rows.retain(|r| similarity(r) >= MIN_SIMILARITY);
    // `relaxed_order` is only nearly sorted.
    rows.sort_by(|a, b| similarity(b).total_cmp(&similarity(a)).then_with(|| newest(b).cmp(&newest(a))));
    let mut ids = HashSet::new();
    rows.retain(|r| ids.insert(r["id"].as_str().unwrap_or("").to_string()));
    Ok(rows)
}

/// What one recall found and how its optional parts went.
#[derive(Debug, Clone, PartialEq)]
pub struct Recall {
    pub items: Vec<Value>,
    /// `used` · `skipped` (nothing to search) · `not_configured` · `unavailable`.
    pub vector: &'static str,
    /// Walk stats + `state` (`used` · `skipped` · `unavailable`).
    pub graph: Value,
}

/// Seeds of the graph walk: BM25 and vector hits, first found first.
fn seed_ids(bm25: &[Value], vector: &[Value]) -> Vec<String> {
    let mut seen = HashSet::new();
    bm25.iter()
        .chain(vector)
        .filter_map(|r| r.get("id").and_then(Value::as_str))
        .filter(|id| seen.insert(*id))
        .map(str::to_string)
        .collect()
}

/// A vector or graph problem never costs the caller the other results.
pub fn recall_items<C: PgClient>(
    client: &mut C,
    req: &RecallRequest<'_>,
    embedder: Option<&dyn Embedder>,
) -> Result<Recall, StoreError> {
    let session = nonblank(req.session_id);
    let principal = nonblank(req.principal_id);
    let skipped = crate::graph_walk::WalkStats::default().to_json("skipped");
    if session.is_none() && principal.is_none() {
        return Ok(Recall { items: vec![], vector: "skipped", graph: skipped });
    }
    let tsq = build_tsquery(req.query);
    let top_k = req.top_k.clamp(1, MAX_TOP_K);

    let (session, short, bm25) = with_tenant_tx(client, req.tenant_id, |c| {
        // Someone else's conversation is no scope; the user's own memory still is.
        let session = match session {
            Some(s) if may_use_session(c, s, principal)? => Some(s),
            _ => None,
        };
        let short = match session {
            Some(s) => c.query(RECALL_SHORT_TERM_SQL, &[json!(s), json!(SHORT_TERM_LIMIT), json!(principal)])?,
            None => vec![],
        };
        let bm25 = match &tsq {
            Some(q) => c.query(
                RECALL_BM25_SQL,
                &[json!(q), json!(principal), json!(session), json!((top_k * 2) as i64)],
            )?,
            None => vec![],
        };
        Ok((session, short, bm25))
    })?;
    let req = &RecallRequest { session_id: session, ..*req };

    let pin = ActivePin::from_env();
    let (vector, state) = match embedder.map(|e| query_vector(req, &pin, e)) {
        None => (vec![], "not_configured"),
        Some(Ok(None)) => (vec![], "skipped"),
        Some(Ok(Some(v))) => match search_vectors(client, req, &pin, &v) {
            Ok(rows) => (rows, "used"),
            Err(e) => {
                eprintln!("recall: vector search failed: {e}");
                (vec![], "unavailable")
            }
        },
        Some(Err(e)) => {
            eprintln!("recall: no query vector: {e}");
            (vec![], "unavailable")
        }
    };
    let seeds = seed_ids(&bm25, &vector);
    let (graph, graph_state) = if seeds.is_empty() {
        (vec![], skipped)
    } else {
        match graph_candidates(client, req.tenant_id, principal, session, &seeds) {
            Ok((rows, stats)) => (rows, stats.to_json("used")),
            Err(e) => {
                eprintln!("recall: graph walk failed: {e}");
                (vec![], crate::graph_walk::WalkStats::default().to_json("unavailable"))
            }
        }
    };
    Ok(Recall {
        items: fuse(req.query, short, bm25, vector, graph, top_k),
        vector: state,
        graph: graph_state,
    })
}

fn item(row: &Value, source: &str, score: f64) -> Value {
    let get = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    json!({
        "id": get("id"),
        "memory_type": row.get("memory_type").cloned().unwrap_or(json!(source)),
        "content": get("content"),
        "session_id": get("session_id"),
        "created_at": get("created_at"),
        "source": source,
        "score": score,
    })
}

/// short_term block first, then BM25, vector and graph hits by summed (weighted) reciprocal rank.
/// Query echoes and repeated content are dropped before ranking, so they do not push the others down.
fn fuse(
    query: &str,
    short: Vec<Value>,
    bm25: Vec<Value>,
    vector: Vec<Value>,
    graph: Vec<Value>,
    top_k: usize,
) -> Vec<Value> {
    let content = |r: &Value| r.get("content").and_then(Value::as_str).unwrap_or("").to_string();
    let distinct = |rows: Vec<Value>, seen: &HashSet<String>| -> Vec<(String, Value)> {
        let mut seen = seen.clone();
        rows.into_iter()
            .map(|r| (content(&r), r))
            .filter(|(c, _)| !c.trim().is_empty() && !is_query_echo(c, query))
            .map(|(c, r)| (dedupe_key(&c), r))
            .filter(|(k, _)| seen.insert(k.clone()))
            .collect()
    };
    let score = |rank: usize| 1.0 / (RRF_K + rank as f64 + 1.0);

    let short = distinct(short, &HashSet::new());
    let seen: HashSet<String> = short.iter().map(|(k, _)| k.clone()).collect();
    let mut out: Vec<Value> = short.iter().enumerate().map(|(i, (_, r))| item(r, "short_term", score(i))).collect();

    // Same content = same memory, whichever row each search found first.
    let mut hits: Vec<(Value, String, f64)> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for (source, weight, rows) in [("bm25", 1.0, bm25), ("vector", 1.0, vector), ("graph", GRAPH_RRF_WEIGHT, graph)] {
        for (rank, (key, row)) in distinct(rows, &seen).into_iter().enumerate() {
            if let Some(&i) = at.get(&key) {
                hits[i].1 = format!("{}+{source}", hits[i].1);
                hits[i].2 += weight * score(rank);
            } else {
                at.insert(key, hits.len());
                hits.push((row, source.to_string(), weight * score(rank)));
            }
        }
    }
    hits.sort_by(|a, b| b.2.total_cmp(&a.2));
    out.extend(hits.iter().map(|(r, source, s)| item(r, source, *s)));
    out.truncate(top_k);
    out
}

/// Live Pooler recall; Lab RecordingClient → empty items (stub status).
pub fn recall_items_or_stub(
    req: &RecallRequest<'_>,
) -> Result<(Recall, &'static str), StoreError> {
    let mut client = crate::sqlx_client::open_pg_client()?;
    match &client {
        OpenClient::Lab(_) => Ok((
            Recall {
                items: vec![],
                vector: "skipped",
                graph: crate::graph_walk::WalkStats::default().to_json("skipped"),
            },
            "accepted_stub",
        )),
        OpenClient::Live(_) => {
            let embedder = GatewayEmbedder::from_env(EMBED_TIMEOUT);
            let recall = recall_items(&mut client, req, embedder.as_ref().map(|e| e as &dyn Embedder))?;
            Ok((recall, "accepted"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const T: &str = "11111111-1111-4111-8111-111111111111";

    fn req<'a>(session: Option<&'a str>, principal: Option<&'a str>, q: &'a str) -> RecallRequest<'a> {
        RecallRequest {
            tenant_id: T,
            session_id: session,
            principal_id: principal,
            query: q,
            top_k: DEFAULT_TOP_K,
        }
    }

    /// Returns canned rows per branch and records every (sql, params).
    #[derive(Default)]
    struct FakeRecall {
        short: Vec<Value>,
        bm25: Vec<Value>,
        vector: Vec<Value>,
        vector_down: bool,
        calls: Vec<(String, Vec<Value>)>,
    }

    impl PgClient for FakeRecall {
        fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, StoreError> {
            self.calls.push((sql.to_string(), params.to_vec()));
            if sql.contains("memory_type = 'short_term'") {
                return Ok(self.short.clone());
            }
            if sql.contains("to_tsquery") {
                return Ok(self.bm25.clone());
            }
            if sql.contains("memory_embeddings") {
                if self.vector_down {
                    return Err(StoreError::QueryFailed("x".into()));
                }
                return Ok(self.vector.clone());
            }
            Ok(vec![])
        }
    }

    fn row(id: &str, mt: &str, content: &str) -> Value {
        json!({"id": id, "memory_type": mt, "content": content, "session_id": "s", "created_at": "2026-12-15T00:00:00Z"})
    }

    fn calls_with<'a>(c: &'a FakeRecall, needle: &str) -> Vec<&'a (String, Vec<Value>)> {
        c.calls.iter().filter(|(s, _)| s.contains(needle)).collect()
    }

    #[test]
    fn tsquery_strips_korean_particles_and_uses_prefix_or() {
        let q = build_tsquery("내가 제일 좋아하는 음식이 뭐라고 했지?").expect("terms");
        assert!(q.contains("'제일':*"), "{q}");
        assert!(q.contains("'음식':*"), "{q}");
        assert!(q.contains(" | "), "{q}");
        assert!(!q.contains("'내가'"), "stopword/short dropped: {q}");
        assert!(!q.contains("했지"), "stopword dropped: {q}");
        let q2 = build_tsquery("평양냉면을 기억해?").expect("terms");
        assert!(q2.contains("'평양냉면':*"), "{q2}");
    }

    #[test]
    fn tsquery_handles_ascii_and_rejects_operators() {
        let q = build_tsquery("Tokyo trip & ramen | !x").expect("terms");
        assert!(q.contains("'tokyo':*") && q.contains("'trip':*") && q.contains("'ramen':*"), "{q}");
        assert!(!q.contains('&') && !q.contains('!'), "{q}");
        assert_eq!(q.matches(" | ").count(), 2, "{q}");
        assert!(build_tsquery("").is_none());
        assert!(build_tsquery("?? 뭐 !").is_none());
    }

    #[test]
    fn tsquery_caps_terms_and_dedupes() {
        let q = build_tsquery("alpha alpha beta gamma delta epsilon zeta eta theta iota kappa").unwrap();
        assert_eq!(q.matches(":*").count(), MAX_QUERY_TERMS);
        assert_eq!(q.matches("'alpha'").count(), 1);
    }

    #[test]
    fn echo_detection() {
        let q = "내가 제일 좋아하는 음식이 뭐라고 했지?";
        assert!(is_query_echo(q, q));
        assert!(is_query_echo(&format!("{q}: {q}"), q));
        assert!(is_query_echo(&format!("Session notes {q}"), q));
        assert!(!is_query_echo("내 이름은 지호이고, 나는 평양냉면을 제일 좋아해.", q));
        assert!(!is_query_echo("anything", ""));
    }

    #[test]
    fn short_term_needs_session_and_bm25_scoped_by_principal_or_session() {
        let mut c = FakeRecall::default();
        recall_items(&mut c, &req(Some("s1"), Some("u1"), "평양냉면"), None).unwrap();
        let st = calls_with(&c, "memory_type = 'short_term'");
        assert_eq!(st.len(), 1);
        assert_eq!(st[0].1[0], json!("s1"));
        let bm = calls_with(&c, "to_tsquery");
        assert_eq!(bm.len(), 1);
        assert!(bm[0].0.contains("principal_id = $"), "{}", bm[0].0);
        assert!(bm[0].0.contains("session_id = $"), "{}", bm[0].0);
        assert!(bm[0].0.contains("valid_until IS NULL"));
        assert!(bm[0].1.contains(&json!("u1")) && bm[0].1.contains(&json!("s1")));
        // tenant GUC tx around both reads
        assert_eq!(c.calls.first().unwrap().0, "BEGIN");
        assert_eq!(c.calls.last().unwrap().0, "COMMIT");
    }

    #[test]
    fn no_session_skips_short_term_and_no_scope_skips_bm25() {
        let mut c = FakeRecall::default();
        recall_items(&mut c, &req(None, Some("u1"), "평양냉면"), None).unwrap();
        assert!(calls_with(&c, "memory_type = 'short_term'").is_empty());
        assert_eq!(calls_with(&c, "to_tsquery").len(), 1);

        let mut c2 = FakeRecall::default();
        let items = recall_items(&mut c2, &req(None, None, "평양냉면"), None).unwrap().items;
        assert!(items.is_empty());
        assert!(calls_with(&c2, "memory_items").is_empty(), "no unscoped read");
    }

    #[test]
    fn short_term_recall_applies_the_hot_window() {
        let window = format!("interval '{} days'", crate::ttl::SHORT_TERM_HOT_DAYS);
        assert!(RECALL_SHORT_TERM_SQL.contains(&format!("created_at > now() - {window}")));
    }

    #[test]
    fn bm25_recall_applies_the_episodic_hot_window() {
        let window = format!("interval '{} months'", crate::ttl::EPISODIC_HOT_MONTHS);
        assert!(RECALL_BM25_SQL.contains(&format!("i.memory_type <> 'episodic' OR i.created_at > now() - {window}")));
        assert!(RECALL_BM25_SQL.contains("src.ephemeral = true"));
        assert!(RECALL_BM25_SQL.contains("source.publish"));
        assert!(RECALL_SHORT_TERM_SQL.contains("src.ephemeral = true"));
    }

    #[test]
    fn empty_query_returns_short_term_only() {
        let mut c = FakeRecall {
            short: vec![row("a", "short_term", "recent turn")],
            ..Default::default()
        };
        let items = recall_items(&mut c, &req(Some("s1"), Some("u1"), ""), None).unwrap().items;
        assert_eq!(items.len(), 1);
        assert!(calls_with(&c, "to_tsquery").is_empty());
    }

    #[test]
    fn fuse_orders_short_then_bm25_drops_echo_and_duplicates() {
        let q = "내가 제일 좋아하는 음식이 뭐라고 했지?";
        let mut c = FakeRecall {
            short: vec![
                row("s-echo", "short_term", &format!("{q}: {q}")),
                row("s-1", "short_term", "내 이름은 지호이고, 나는 평양냉면을 제일 좋아해.: 내 이름은 지호이고, 나는 평양냉면을 제일 좋아해."),
            ],
            bm25: vec![
                row("b-echo", "episodic", q),
                row("b-dup", "episodic", "내 이름은 지호이고, 나는 평양냉면을 제일 좋아해."),
                row("b-1", "semantic", "Session notes 나는 매운 음식을 아주 좋아해."),
            ],
            ..Default::default()
        };
        let items = recall_items(&mut c, &req(Some("s1"), Some("u1"), q), None).unwrap().items;
        let ids: Vec<&str> = items.iter().map(|v| v["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["s-1", "b-1"], "{items:?}");
        assert_eq!(items[0]["source"], json!("short_term"));
        assert_eq!(items[1]["source"], json!("bm25"));
        assert!(items[1]["score"].as_f64().unwrap() > 0.0);
    }

    #[test]
    fn top_k_caps_total() {
        let bm25: Vec<Value> = (0..30).map(|i| row(&format!("b{i}"), "episodic", &format!("fact number {i}"))).collect();
        let mut c = FakeRecall { bm25, ..Default::default() };
        let mut r = req(Some("s1"), Some("u1"), "fact");
        r.top_k = 5;
        assert_eq!(recall_items(&mut c, &r, None).unwrap().items.len(), 5);
    }

    #[test]
    fn parse_flat_and_envelope_principal_and_top_k() {
        let p = parse_recall_params(&json!({
            "tenant_id": T, "session_id": "s1", "query": "q",
            "principal": {"id": "u1", "tenant_id": T}
        }))
        .unwrap();
        assert_eq!(p.principal_id.as_deref(), Some("u1"));
        assert_eq!(p.session_id.as_deref(), Some("s1"));
        assert_eq!(p.top_k, DEFAULT_TOP_K);

        let p = parse_recall_params(&json!({
            "tenant_id": T,
            "payload": {"query": "q", "session_id": " ", "principal_id": "u2", "top_k": 500}
        }))
        .unwrap();
        assert_eq!(p.principal_id.as_deref(), Some("u2"));
        assert_eq!(p.session_id, None, "blank session dropped");
        assert_eq!(p.top_k, MAX_TOP_K);
    }

    #[test]
    fn parse_requires_tenant_and_query_or_session() {
        assert!(parse_recall_params(&json!({"query": "q"})).is_err());
        assert!(parse_recall_params(&json!({"tenant_id": T})).is_err());
        let p = parse_recall_params(&json!({"tenant_id": T, "query": "", "session_id": "s1"})).unwrap();
        assert_eq!(p.query, "");
    }

    #[test]
    fn stub_path_when_no_pooler_password() {
        let _g = crate::test_env_lock::lock();
        crate::test_env_lock::clear_database_env();
        let (recall, status) = recall_items_or_stub(&req(Some("s1"), None, "marker")).expect("stub ok");
        assert!(recall.items.is_empty());
        assert_eq!(status, "accepted_stub");
        assert_eq!(recall.graph["state"], json!("skipped"));
    }

    struct Emb(bool);
    impl Embedder for Emb {
        fn embed(&self, _: &str, pin: &ActivePin, texts: &[String]) -> Result<Vec<Vec<f64>>, crate::embed::EmbedError> {
            if self.0 { Ok(vec![vec![1.0; pin.dims]; texts.len()]) } else { Err(crate::embed::EmbedError::Unavailable("x".into())) }
        }
    }
    fn near(id: &str, content: &str, similarity: f64) -> Value {
        let mut r = row(id, "semantic", content);
        r["similarity"] = json!(similarity);
        r
    }
    fn ids(items: &[Value]) -> Vec<&str> {
        items.iter().map(|v| v["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn found_by_both_ranks_first_and_far_vectors_are_not_memories() {
        let mut c = FakeRecall {
            short: vec![row("s", "short_term", "recent")],
            bm25: vec![row("b1", "episodic", "only words"), row("b2", "semantic", "both ways")],
            vector: vec![
                near("v-low", "unrelated", MIN_SIMILARITY - 0.01),
                near("v2", "only meaning", 0.5),
                near("v-short", "recent", 0.6), // already in the short_term block
                near("other-row", "both ways", 0.9), // same memory saved twice
            ],
            ..Default::default()
        };
        let Recall { items, vector: state, .. } =
            recall_items(&mut c, &req(Some("s1"), Some("u1"), "질문 단어"), Some(&Emb(true))).unwrap();
        assert_eq!((ids(&items), state), (vec!["s", "b2", "b1", "v2"], "used"));
        let sources: Vec<&str> = items.iter().map(|i| i["source"].as_str().unwrap()).collect();
        assert_eq!(sources, ["short_term", "bm25+vector", "bm25", "vector"]);
        let v = calls_with(&c, "memory_embeddings");
        assert!(v[0].1[2..] == [json!(T), json!("u1"), json!("s1")], "scoped like BM25: {:?}", &v[0].1[1..]);
        assert_eq!(calls_with(&c, "hnsw.iterative_scan").len(), 1);
    }

    #[test]
    fn vector_problems_keep_the_other_results() {
        for (emb, vector_down) in [(Emb(false), false), (Emb(true), true)] {
            let mut c = FakeRecall { bm25: vec![row("b", "episodic", "x")], vector_down, ..Default::default() };
            let Recall { items, vector: state, .. } = recall_items(&mut c, &req(None, Some("u1"), "질문"), Some(&emb)).unwrap();
            assert_eq!((ids(&items), state), (vec!["b"], "unavailable"));
        }
    }

    /// Graph rows for the walk SQL; everything else as [`FakeRecall`].
    struct WithGraph {
        base: FakeRecall,
        nodes: Vec<Value>,
        edges: Vec<Value>,
        items: Vec<Value>,
        down: bool,
    }

    impl PgClient for WithGraph {
        fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, StoreError> {
            let graph = sql.contains("memory_nodes") || sql.contains("jsonb_array_elements_text($1::jsonb)");
            if graph && self.down {
                return Err(StoreError::QueryFailed("x".into()));
            }
            if sql.contains("memory_edges") {
                return Ok(self.edges.clone());
            }
            if sql.contains("memory_nodes") {
                return Ok(self.nodes.clone());
            }
            if graph {
                return Ok(self.items.clone());
            }
            self.base.query(sql, params)
        }
    }

    fn with_graph(down: bool) -> WithGraph {
        WithGraph {
            base: FakeRecall {
                bm25: vec![row("b1", "episodic", "seed words"), row("b2", "semantic", "second hit")],
                ..Default::default()
            },
            nodes: vec![json!({"node_id": "n-b1", "item_id": "b1"})],
            edges: vec![
                json!({"from_id": "n-b1", "node_id": "n-g", "item_id": "g1"}),
                json!({"from_id": "n-b1", "node_id": "n-b2", "item_id": "b2"}),
            ],
            items: vec![row("g1", "semantic", "graph neighbour"), row("b2", "semantic", "second hit")],
            down,
        }
    }

    #[test]
    fn graph_neighbours_join_rrf_at_half_weight() {
        let mut c = with_graph(false);
        let recall = recall_items(&mut c, &req(Some("s1"), Some("u1"), "seed"), None).unwrap();
        // b2 is a seed item: it reaches the graph but is not counted twice.
        assert_eq!(ids(&recall.items), ["b1", "b2", "g1"]);
        let sources: Vec<&str> = recall.items.iter().map(|i| i["source"].as_str().unwrap()).collect();
        assert_eq!(sources, ["bm25", "bm25", "graph"]);
        let g1 = recall.items[2]["score"].as_f64().unwrap();
        assert!((g1 - GRAPH_RRF_WEIGHT / (RRF_K + 1.0)).abs() < 1e-12, "{g1}");
        assert_eq!(recall.graph["state"], json!("used"));
        assert_eq!(recall.graph["seeds"], json!(1));
    }

    #[test]
    fn graph_problems_keep_the_other_results() {
        let mut c = with_graph(true);
        let recall = recall_items(&mut c, &req(Some("s1"), Some("u1"), "seed"), None).unwrap();
        assert_eq!(ids(&recall.items), ["b1", "b2"]);
        assert_eq!(recall.graph["state"], json!("unavailable"));
    }

    #[test]
    fn no_hits_no_walk() {
        let mut c = FakeRecall { short: vec![row("s", "short_term", "recent")], ..Default::default() };
        let recall = recall_items(&mut c, &req(Some("s1"), Some("u1"), "seed"), None).unwrap();
        assert!(calls_with(&c, "memory_nodes").is_empty());
        assert_eq!(recall.graph["state"], json!("skipped"));
    }

    #[test]
    fn nothing_to_search_asks_for_no_vector() {
        // A failing embedder would show up as "unavailable".
        for r in [req(Some("s1"), None, " "), req(None, None, "질문")] {
            let mut c = FakeRecall::default();
            assert_eq!(recall_items(&mut c, &r, Some(&Emb(false))).unwrap().vector, "skipped");
            assert!(calls_with(&c, "memory_embeddings").is_empty());
        }
    }

    #[test]
    fn vector_recall_applies_the_episodic_hot_window() {
        let window = format!("interval '{} months'", crate::ttl::EPISODIC_HOT_MONTHS);
        assert!(vector_sql(1024).contains(&format!("i.memory_type <> 'episodic' OR i.created_at > now() - {window}")));
    }
}
