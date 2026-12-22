//! Live recall: session short_term block + principal-scoped BM25 (episodic/long_term/semantic).
//! Vector (`query_embedding`) and graph walk branches = follow-up (DESIGN «Recall RPC»).

use crate::sqlx_client::OpenClient;
use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const SHORT_TERM_LIMIT: i64 = 4;
pub const DEFAULT_TOP_K: usize = 12;
pub const MAX_TOP_K: usize = 50;
const MAX_QUERY_TERMS: usize = 8;
/// RRF constant (DESIGN «fuse» k=60).
const RRF_K: f64 = 60.0;

/// Session-scoped recent short_term block (no query filter · RLS via tenant GUC).
/// Hot window = `ttl::SHORT_TERM_HOT_DAYS`: the monthly partition is dropped only 14 days after the
/// month ends, so rows up to ~45 days old still exist and must be filtered here.
const RECALL_SHORT_TERM_SQL: &str = r#"
SELECT id::text AS id,
       memory_type::text AS memory_type,
       content,
       session_id,
       created_at
  FROM memory_items
 WHERE memory_type = 'short_term'
   AND valid_until IS NULL
   AND created_at > now() - interval '14 days'
   AND session_id = $1
 ORDER BY created_at DESC
 LIMIT $2
"#;

/// BM25-ish (`ts_rank_cd`) over durable types, scoped to the principal (any session) or the session.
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
      OR ($3::text IS NOT NULL AND i.session_id = $3)
       )
 ORDER BY ts_rank_cd(i.content_tsv, q.tsq) DESC, i.created_at DESC
 LIMIT $4
"#;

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

pub fn recall_items<C: PgClient>(
    client: &mut C,
    req: &RecallRequest<'_>,
) -> Result<Vec<Value>, StoreError> {
    let nonblank = |s: Option<&str>| s.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let session = nonblank(req.session_id);
    let principal = nonblank(req.principal_id);
    let tsq = if session.is_some() || principal.is_some() {
        build_tsquery(req.query)
    } else {
        None
    };
    if session.is_none() && tsq.is_none() {
        return Ok(vec![]);
    }
    let top_k = req.top_k.clamp(1, MAX_TOP_K);

    let (short, bm25) = with_tenant_tx(client, req.tenant_id, |c| {
        let short = match &session {
            Some(s) => c.query(RECALL_SHORT_TERM_SQL, &[json!(s), json!(SHORT_TERM_LIMIT)])?,
            None => vec![],
        };
        let bm25 = match &tsq {
            Some(q) => c.query(
                RECALL_BM25_SQL,
                &[json!(q), json!(principal), json!(session), json!((top_k * 2) as i64)],
            )?,
            None => vec![],
        };
        Ok((short, bm25))
    })?;

    Ok(fuse(req.query, short, bm25, top_k))
}

/// short_term block first, then BM25 by rank; drop query echoes and duplicate content.
fn fuse(query: &str, short: Vec<Value>, bm25: Vec<Value>, top_k: usize) -> Vec<Value> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<Value> = Vec::new();
    for (source, rows) in [("short_term", short), ("bm25", bm25)] {
        for (rank, row) in rows.into_iter().enumerate() {
            if out.len() >= top_k {
                return out;
            }
            let content = row.get("content").and_then(|v| v.as_str()).unwrap_or("");
            if content.trim().is_empty() || is_query_echo(content, query) {
                continue;
            }
            if !seen.insert(dedupe_key(content)) {
                continue;
            }
            out.push(json!({
                "id": row.get("id").cloned().unwrap_or(Value::Null),
                "memory_type": row.get("memory_type").cloned().unwrap_or(json!(source)),
                "content": content,
                "session_id": row.get("session_id").cloned().unwrap_or(Value::Null),
                "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
                "source": source,
                "score": 1.0 / (RRF_K + rank as f64 + 1.0),
            }));
        }
    }
    out
}

/// Live Pooler recall; Lab RecordingClient → empty items (stub status).
pub fn recall_items_or_stub(
    req: &RecallRequest<'_>,
) -> Result<(Vec<Value>, &'static str), StoreError> {
    let mut client = crate::sqlx_client::open_pg_client()?;
    match &client {
        OpenClient::Lab(_) => Ok((vec![], "accepted_stub")),
        OpenClient::Live(_) => {
            let items = recall_items(&mut client, req)?;
            Ok((items, "accepted"))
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
        recall_items(&mut c, &req(Some("s1"), Some("u1"), "평양냉면")).unwrap();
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
        recall_items(&mut c, &req(None, Some("u1"), "평양냉면")).unwrap();
        assert!(calls_with(&c, "memory_type = 'short_term'").is_empty());
        assert_eq!(calls_with(&c, "to_tsquery").len(), 1);

        let mut c2 = FakeRecall::default();
        let items = recall_items(&mut c2, &req(None, None, "평양냉면")).unwrap();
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
    }

    #[test]
    fn empty_query_returns_short_term_only() {
        let mut c = FakeRecall {
            short: vec![row("a", "short_term", "recent turn")],
            ..Default::default()
        };
        let items = recall_items(&mut c, &req(Some("s1"), Some("u1"), "")).unwrap();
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
        let items = recall_items(&mut c, &req(Some("s1"), Some("u1"), q)).unwrap();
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
        assert_eq!(recall_items(&mut c, &r).unwrap().len(), 5);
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
        let (items, status) =
            recall_items_or_stub(&req(Some("s1"), None, "marker")).expect("stub ok");
        assert!(items.is_empty());
        assert_eq!(status, "accepted_stub");
    }
}
