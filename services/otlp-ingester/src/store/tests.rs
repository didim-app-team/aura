use super::*;
use crate::decode::tests::{i, kv, s};
use crate::decode::decode_request;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, KeyValue};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{status::StatusCode, ResourceSpans, ScopeSpans, Span, Status};
use prost::Message;
use serde_json::{json, Value};
use sqlx::postgres::PgPoolOptions;

fn row(trace: &str, id: &str, start: i64) -> SpanRow {
    let t = DateTime::from_timestamp(start, 0).unwrap();
    SpanRow {
        trace_id: trace.into(),
        span_id: id.into(),
        parent_id: None,
        name: id.into(),
        span_kind: "CHAIN".into(),
        start_time: t,
        end_time: t + chrono::Duration::seconds(1),
        attributes: json!({}),
        events: json!([]),
        status_code: "UNSET",
        status_message: String::new(),
        session_id: None,
        llm_token_count_prompt: None,
        llm_token_count_completion: None,
    }
}

#[test]
fn schema_names_are_restricted() {
    assert!(valid_schema("phoenix"));
    assert!(valid_schema("_p2"));
    assert!(!valid_schema("Phoenix"));
    assert!(!valid_schema("2p"));
    assert!(!valid_schema("p;drop"));
    assert!(!valid_schema(""));
    assert!(!valid_schema(&"a".repeat(64)));
}

#[test]
fn plan_dedupes_spans_and_aggregates_traces() {
    let mut a = row("t1", "s2", 100);
    a.session_id = Some("sess".into());
    let b = row("t1", "s1", 50);
    let dup = row("t1", "s2", 10);
    let other = row("t2", "s3", 70);
    let p = plan(vec![
        Batch { project: "p1".into(), spans: vec![a, b] },
        Batch { project: "p2".into(), spans: vec![dup, other] },
    ]);
    assert_eq!(p.projects, vec!["p1", "p2"]);
    let ids: Vec<&str> = p.spans.iter().map(|(_, s)| s.span_id.as_str()).collect();
    assert_eq!(ids, vec!["s1", "s2", "s3"], "sorted, duplicate s2 dropped");
    let t1 = &p.traces["t1"];
    assert_eq!(t1.project, "p1");
    assert_eq!(t1.session_id.as_deref(), Some("sess"));
    assert_eq!(t1.start.timestamp(), 50);
    assert_eq!(t1.end.timestamp(), 101);
    assert_eq!(p.traces["t2"].project, "p2");
}

#[test]
fn plan_of_empty_batches_is_empty() {
    assert!(plan(vec![Batch { project: "p".into(), spans: vec![] }]).spans.is_empty());
}

// ---- live PostgreSQL (Phoenix-migrated schema) ------------------------------------------------
// AURA_OTLP_TEST_PG_URL=postgres://… with schema `phoenix` migrated by Phoenix 23.2.0.
// `deploy/dev/otlp-ingester/run-live-tests.sh` prepares it in Docker.

/// Unique per test in this process (counter) and across runs (clock): tests share one database.
fn seed() -> [u8; 4] {
    static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as u32;
    let k = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    (n.wrapping_mul(64) ^ k).to_be_bytes()
}

struct Fx {
    seed: [u8; 4],
    now: u64,
}

impl Fx {
    fn new() -> Self {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64;
        Self { seed: seed(), now }
    }
    fn tid(&self, t: u8) -> Vec<u8> {
        [&self.seed[..], &[t; 12]].concat()
    }
    fn sid(&self, id: u8) -> Vec<u8> {
        [&self.seed[..], &[id; 4]].concat()
    }
    fn hex(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }
    fn project(&self, tag: &str) -> String {
        format!("t-{tag}-{}", Self::hex(&self.seed))
    }
    #[allow(clippy::too_many_arguments)]
    fn span(&self, t: u8, id: u8, parent: Option<u8>, offset_ms: u64, attrs: Vec<KeyValue>, error: bool) -> Span {
        let start = self.now + offset_ms * 1_000_000;
        Span {
            trace_id: self.tid(t),
            span_id: self.sid(id),
            parent_span_id: parent.map(|p| self.sid(p)).unwrap_or_default(),
            name: format!("span-{id}"),
            start_time_unix_nano: start,
            end_time_unix_nano: start + 250_000_000,
            attributes: attrs,
            status: error.then(|| Status { code: StatusCode::Error as i32, message: "boom".into() }),
            ..Default::default()
        }
    }
}

fn req(project: &str, spans: Vec<Span>) -> ExportTraceServiceRequest {
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                attributes: vec![s("openinference.project.name", project)],
                ..Default::default()
            }),
            scope_spans: vec![ScopeSpans { spans, ..Default::default() }],
            ..Default::default()
        }],
    }
}

fn batch(project: &str, r: &ExportTraceServiceRequest) -> Batch {
    Batch { project: project.into(), spans: decode_request(r) }
}

fn llm(prompt: i64, completion: i64) -> Vec<KeyValue> {
    vec![
        s("openinference.span.kind", "LLM"),
        i("llm.token_count.prompt", prompt),
        i("llm.token_count.completion", completion),
    ]
}

fn chain(extra: Vec<KeyValue>) -> Vec<KeyValue> {
    [vec![s("openinference.span.kind", "CHAIN")], extra].concat()
}

/// Two flushes: orphans first, parents later (out-of-order arrival), plus a re-sent duplicate.
fn tree(fx: &Fx, project: &str) -> Vec<ExportTraceServiceRequest> {
    let sess = vec![s("session.id", &format!(" sess-{} ", Fx::hex(&fx.seed)))];
    let mut failed = fx.span(1, 5, Some(1), 40, chain(vec![
        s("metadata", r#"{"a": 1, "b": [true, null]}"#),
        s("llm.input_messages.0.message.role", "user"),
        s("llm.input_messages.0.message.content", "hi\u{0}there"),
        i("retrieval.documents.1.document.score", 3),
    ]), true);
    failed.events = vec![opentelemetry_proto::tonic::trace::v1::span::Event {
        time_unix_nano: fx.now + 41_000_000,
        name: "exception".into(),
        attributes: vec![
            s("exception.type", "ValueError"),
            s("exception.message", "bad"),
            s("exception.stacktrace", "tb"),
            s("other", "dropped?"),
        ],
        ..Default::default()
    }];
    vec![
        req(project, vec![
            fx.span(1, 4, Some(2), 30, llm(3, 2), true),
            failed,
            fx.span(2, 9, None, 5, chain(vec![kv("input.value", any_value::Value::IntValue(7))]), false),
        ]),
        req(project, vec![
            fx.span(1, 1, None, 0, chain(sess.clone()), false),
            fx.span(1, 2, Some(1), 10, llm(10, 5), false),
            fx.span(1, 3, Some(2), 20, chain(vec![]), false),
        ]),
        req(project, vec![fx.span(1, 2, Some(1), 10, llm(10, 5), false)]),
    ]
}

async fn live() -> Option<PgStore> {
    let Ok(url) = std::env::var("AURA_OTLP_TEST_PG_URL") else {
        eprintln!("skip: AURA_OTLP_TEST_PG_URL unset");
        return None;
    };
    let pool = PgPoolOptions::new().max_connections(4).connect(&url).await.expect("connect");
    Some(PgStore::new(pool, "phoenix").unwrap())
}

const SNAPSHOT: &str = "SELECT coalesce(jsonb_agg(x ORDER BY x->>'span_id'), '[]') FROM ( \
    SELECT jsonb_build_object( \
      'span_id', s.span_id, 'parent_id', s.parent_id, 'name', s.name, 'kind', s.span_kind, \
      'start', s.start_time, 'end', s.end_time, 'attributes', s.attributes, 'events', s.events, \
      'status', s.status_code, 'message', s.status_message, \
      'cum', jsonb_build_array(s.cumulative_error_count, s.cumulative_llm_token_count_prompt, \
                               s.cumulative_llm_token_count_completion), \
      'llm', jsonb_build_array(s.llm_token_count_prompt, s.llm_token_count_completion), \
      'trace', jsonb_build_array(t.trace_id, t.start_time, t.end_time), \
      'session', (SELECT jsonb_build_array(ps.session_id, ps.start_time, ps.end_time, ps.project_id = p.id) \
                  FROM phoenix.project_sessions ps WHERE ps.id = t.project_session_rowid)) AS x \
    FROM phoenix.spans s JOIN phoenix.traces t ON t.id = s.trace_rowid \
    JOIN phoenix.projects p ON p.id = t.project_rowid WHERE p.name = $1) q";

async fn snapshot(pool: &PgPool, project: &str) -> Vec<Value> {
    let v: Value = sqlx::query_scalar(SNAPSHOT).bind(project).fetch_one(pool).await.unwrap();
    v.as_array().unwrap().clone()
}

fn by_name<'a>(rows: &'a [Value], name: &str) -> &'a Value {
    rows.iter().find(|r| r["name"] == name).unwrap_or_else(|| panic!("{name} missing"))
}

#[tokio::test]
async fn live_revision_matches_pinned_phoenix() {
    let Some(store) = live().await else { return };
    assert_eq!(store.revision().await.unwrap().as_deref(), Some(EXPECTED_REVISION));
    assert!(store.schema_matches().await.unwrap());
    let other = PgStore::new(store.pool().clone(), "no_such_schema").unwrap();
    assert_eq!(other.revision().await.unwrap(), None);
    assert!(!other.schema_matches().await.unwrap());
}

#[tokio::test]
async fn live_cumulative_counts_survive_out_of_order_and_duplicates() {
    let Some(store) = live().await else { return };
    let fx = Fx::new();
    let p = fx.project("cum");
    for r in tree(&fx, &p) {
        store.write_plan(plan(vec![batch(&p, &r)])).await.unwrap();
    }
    let rows = snapshot(store.pool(), &p).await;
    assert_eq!(rows.len(), 6);
    assert_eq!(by_name(&rows, "span-1")["cum"], json!([2, 13, 7]));
    assert_eq!(by_name(&rows, "span-2")["cum"], json!([1, 13, 7]));
    assert_eq!(by_name(&rows, "span-4")["cum"], json!([1, 3, 2]));
    assert_eq!(by_name(&rows, "span-5")["cum"], json!([1, 0, 0]));
    assert_eq!(by_name(&rows, "span-2")["llm"], json!([10, 5]));
    assert_eq!(by_name(&rows, "span-1")["llm"], json!([null, null]));
    assert_eq!(by_name(&rows, "span-4")["status"], "ERROR");
}

#[tokio::test]
async fn live_single_flush_equals_incremental() {
    let Some(store) = live().await else { return };
    let fx = Fx::new();
    let p = fx.project("one");
    let batches = tree(&fx, &p).iter().map(|r| batch(&p, r)).collect();
    assert_eq!(store.write_plan(plan(batches)).await.unwrap(), 6);
    let rows = snapshot(store.pool(), &p).await;
    assert_eq!(by_name(&rows, "span-1")["cum"], json!([2, 13, 7]));
    assert_eq!(by_name(&rows, "span-2")["cum"], json!([1, 13, 7]));
}

#[tokio::test]
async fn live_sessions_attach_once_and_cover_traces() {
    let Some(store) = live().await else { return };
    let fx = Fx::new();
    let p = fx.project("sess");
    for r in tree(&fx, &p) {
        store.write_plan(plan(vec![batch(&p, &r)])).await.unwrap();
    }
    let rows = snapshot(store.pool(), &p).await;
    let root = by_name(&rows, "span-1");
    let sess = &root["session"];
    assert_eq!(sess[0], json!(format!("sess-{}", Fx::hex(&fx.seed))), "trimmed");
    assert_eq!(sess[1], root["trace"][1]);
    assert_eq!(sess[2], root["trace"][2]);
    assert_eq!(sess[3], json!(true));
    assert_eq!(by_name(&rows, "span-9")["session"], Value::Null);
}

#[tokio::test]
async fn live_existing_trace_keeps_its_project() {
    let Some(store) = live().await else { return };
    let fx = Fx::new();
    let (a, b) = (fx.project("a"), fx.project("b"));
    store.write_plan(plan(vec![batch(&a, &req(&a, vec![fx.span(1, 1, None, 0, vec![], false)]))])).await.unwrap();
    store.write_plan(plan(vec![batch(&b, &req(&b, vec![fx.span(1, 2, Some(1), 5, vec![], false)]))])).await.unwrap();
    assert_eq!(snapshot(store.pool(), &a).await.len(), 2);
    assert!(snapshot(store.pool(), &b).await.is_empty());
}

#[tokio::test]
async fn live_retention_deletes_old_traces_and_empty_sessions() {
    let Some(store) = live().await else { return };
    let mut fx = Fx::new();
    let old = fx.now - 6 * 86_400 * 1_000_000_000;
    let p = fx.project("ret");
    fx.now = old;
    let sess = vec![s("session.id", &format!("old-{}", Fx::hex(&fx.seed)))];
    store.write_plan(plan(vec![batch(&p, &req(&p, vec![fx.span(1, 1, None, 0, sess, false)]))])).await.unwrap();
    fx.now = old + 6 * 86_400 * 1_000_000_000;
    store.write_plan(plan(vec![batch(&p, &req(&p, vec![fx.span(2, 2, None, 0, vec![], false)]))])).await.unwrap();
    assert_eq!(snapshot(store.pool(), &p).await.len(), 2);

    let cutoff = Utc::now() - chrono::Duration::days(RETENTION_DAYS);
    assert!(store.delete_older_than(cutoff).await.unwrap() >= 1);
    let rows = snapshot(store.pool(), &p).await;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["name"], "span-2");
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM phoenix.project_sessions WHERE session_id = $1")
        .bind(format!("old-{}", Fx::hex(&fx.seed)))
        .fetch_one(store.pool())
        .await
        .unwrap();
    assert_eq!(left, 0);
}

/// Same requests through real Phoenix 23.2.0 (`/v1/traces`) and through the injector must leave
/// identical rows. AURA_OTLP_TEST_PHOENIX_URL=http://… AURA_OTLP_TEST_REF_PG_URL=<Phoenix's DB>.
#[tokio::test]
async fn live_rows_match_phoenix_own_ingestion() {
    let Some(store) = live().await else { return };
    let (Ok(phx), Ok(ref_url)) =
        (std::env::var("AURA_OTLP_TEST_PHOENIX_URL"), std::env::var("AURA_OTLP_TEST_REF_PG_URL"))
    else {
        eprintln!("skip: AURA_OTLP_TEST_PHOENIX_URL / AURA_OTLP_TEST_REF_PG_URL unset");
        return;
    };
    let fx = Fx::new();
    let p = fx.project("cmp");
    let http = reqwest::Client::new();
    for r in tree(&fx, &p) {
        let res = http
            .post(format!("{phx}/v1/traces"))
            .header("content-type", "application/x-protobuf")
            .body(r.encode_to_vec())
            .send()
            .await
            .unwrap();
        assert!(res.status().is_success(), "phoenix {}", res.status());
        // Phoenix batches inserts; wait so arrival order is preserved like the injector's flushes.
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        store.write_plan(plan(vec![batch(&p, &r)])).await.unwrap();
    }
    let ref_pool = PgPoolOptions::new().max_connections(1).connect(&ref_url).await.unwrap();
    let mut want = vec![];
    for _ in 0..30 {
        want = snapshot(&ref_pool, &p).await;
        if want.len() == 6 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    let got = snapshot(store.pool(), &p).await;
    assert_eq!(want.len(), 6, "phoenix ingested {want:#?}");
    for (w, g) in want.iter().zip(&got) {
        assert_eq!(w, g, "span {}", w["name"]);
    }
}
