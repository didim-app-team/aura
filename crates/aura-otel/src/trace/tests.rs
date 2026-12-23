use super::*;
use serde_json::json;
use std::sync::Mutex;

fn fixture() -> (String, Vec<SpanRecord>) {
    let fx: Value = serde_json::from_str(include_str!("../../../../services/otel/testdata/otlp-spans.json")).unwrap();
    let kind = |k: i64| match k {
        2 => span::SpanKind::Server,
        3 => span::SpanKind::Client,
        _ => span::SpanKind::Internal,
    };
    let spans = fx["spans"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| SpanRecord {
            trace_id: s["traceId"].as_str().unwrap().into(),
            span_id: s["spanId"].as_str().unwrap().into(),
            parent_span_id: s["parentSpanId"].as_str().map(String::from),
            name: s["name"].as_str().unwrap().into(),
            kind: kind(s["kind"].as_i64().unwrap()),
            start_ns: s["startNs"].as_str().unwrap().parse().unwrap(),
            end_ns: s["endNs"].as_str().unwrap().parse().unwrap(),
            attributes: s["attributes"].as_object().unwrap().clone(),
            events: s["events"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| SpanEvent {
                    time_ns: e["timeNs"].as_str().unwrap().parse().unwrap(),
                    name: e["name"].as_str().unwrap().into(),
                    attributes: e["attributes"].as_object().unwrap().clone(),
                })
                .collect(),
            status: match s["status"]["code"].as_i64() {
                Some(1) => Some((status::StatusCode::Ok, String::new())),
                Some(2) => Some((status::StatusCode::Error, s["status"]["message"].as_str().unwrap_or("").into())),
                _ => None,
            },
        })
        .collect();
    (fx["service"].as_str().unwrap().into(), spans)
}

#[test]
fn encoder_matches_shared_fixture_bytes() {
    let (service, spans) = fixture();
    let (payloads, oversized) = encode_requests(&spans, &service, MAX_BATCH_SPANS, MAX_BATCH_BYTES);
    assert_eq!(oversized, 0);
    assert_eq!(payloads, vec![include_bytes!("../../../../services/otel/testdata/otlp-spans.bin").to_vec()]);
}

#[test]
fn traceparent_parse_and_format() {
    let tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    let p = Traceparent::parse(tp).unwrap();
    assert_eq!((p.trace_id.as_str(), p.span_id.as_str(), p.flags), ("4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7", 1));
    assert_eq!(p.header(), tp);
    assert_eq!(Traceparent::parse(&format!(" {} ", tp.to_uppercase())), Some(p));
    for bad in [
        "",
        "garbage",
        "01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
        "00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01",
    ] {
        assert_eq!(Traceparent::parse(bad), None, "{bad}");
    }
}

#[test]
fn batches_respect_span_and_byte_limits() {
    let (_, spans) = fixture();
    let base = spans[0].clone();
    let many: Vec<_> = (0..130).map(|i| SpanRecord { span_id: format!("{i:016x}"), ..base.clone() }).collect();
    assert_eq!(encode_requests(&many, "s", MAX_BATCH_SPANS, MAX_BATCH_BYTES).0.len(), 3);
    let mut big = base.clone();
    big.attributes.insert("input.value".into(), json!("x".repeat(200 * 1024)));
    let (p, _) = encode_requests(&vec![big; 4], "s", MAX_BATCH_SPANS, MAX_BATCH_BYTES);
    assert_eq!(p.len(), 2);
    assert!(p.iter().all(|b| b.len() <= MAX_BATCH_BYTES));
    let mut huge = base.clone();
    huge.attributes.insert("input.value".into(), json!("x".repeat(600 * 1024)));
    assert_eq!(encode_requests(&[huge, base], "s", MAX_BATCH_SPANS, MAX_BATCH_BYTES).1, 1);
}

#[test]
fn span_lifecycle_parents_and_sanitizes() {
    let parent = Traceparent::parse("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").unwrap();
    let mut s = SpanRecord::start("llm.chat", Some(&parent), span::SpanKind::Client);
    assert_eq!(s.trace_id, parent.trace_id);
    assert_eq!(s.parent_span_id.as_deref(), Some("00f067aa0ba902b7"));
    assert_eq!(s.span_id.len(), 16);
    s.set("aura.tenant_id", "t").set("api_key", "sk-secretsecret").set("input.value", "hi");
    s.set_error("Timeout", "slow");
    let done = s.clone().end(false);
    assert!(done.end_ns >= done.start_ns);
    assert!(done.attributes.contains_key("aura.tenant_id"));
    assert!(!done.attributes.contains_key("api_key") && !done.attributes.contains_key("input.value"));
    assert_eq!(done.status.as_ref().unwrap().0, status::StatusCode::Error);
    assert!(s.end(true).attributes.contains_key("input.value"));
    let root = SpanRecord::start("r", None, span::SpanKind::Internal);
    assert_eq!((root.trace_id.len(), root.parent_span_id), (32, None));
}

type Sent = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

#[derive(Clone, Default)]
struct Fake {
    sent: Sent,
    fail: bool,
    delay: Option<Duration>,
}

impl Publisher for Fake {
    async fn publish(&self, project: &str, payload: Vec<u8>) -> Result<(), String> {
        if let Some(d) = self.delay {
            tokio::time::sleep(d).await;
        }
        if self.fail {
            return Err("down".into());
        }
        self.sent.lock().unwrap().push((project.into(), payload));
        Ok(())
    }
}

fn ctx(tenant: &str) -> SpanRecord {
    let mut s = SpanRecord::start("s", None, span::SpanKind::Internal);
    s.set("aura.tenant_id", tenant).set("aura.session_id", "s").set("aura.run_id", "r");
    s.end(false)
}

async fn settle(stats: &ExportStats, n: u64) {
    for _ in 0..200 {
        let done = stats.published.load(Ordering::Relaxed)
            + stats.dropped_publish.load(Ordering::Relaxed)
            + stats.dropped_no_tenant.load(Ordering::Relaxed);
        if done >= n {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}

#[tokio::test]
async fn exporter_groups_by_tenant_and_drops_without_tenant() {
    let fake = Fake::default();
    let ex = Exporter::spawn(fake.clone(), "svc", 16, Duration::from_millis(20));
    ex.record(ctx("a"));
    ex.record(ctx("b"));
    ex.record(ctx("a"));
    let mut anon = SpanRecord::start("x", None, span::SpanKind::Internal);
    anon.set("aura.run_id", "r");
    ex.record(anon.end(false));
    settle(&ex.stats, 3).await;
    let sent = fake.sent.lock().unwrap().clone();
    let projects: Vec<&str> = sent.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(projects, vec!["a", "b"]);
    let req = ExportTraceServiceRequest::decode(sent[0].1.as_slice()).unwrap();
    assert_eq!(req.resource_spans[0].scope_spans[0].spans.len(), 2);
    assert_eq!(ex.stats.dropped_no_tenant.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn exporter_drops_when_full_or_publish_fails() {
    let slow = Fake { delay: Some(Duration::from_millis(200)), ..Default::default() };
    let ex = Exporter::spawn(slow, "svc", 2, Duration::from_millis(1));
    ex.record(ctx("a"));
    tokio::time::sleep(Duration::from_millis(20)).await;
    for _ in 0..10 {
        ex.record(ctx("a"));
    }
    assert!(ex.stats.dropped_full.load(Ordering::Relaxed) >= 7);

    let down = Exporter::spawn(Fake { fail: true, ..Default::default() }, "svc", 4, Duration::from_millis(5));
    down.record(ctx("a"));
    settle(&down.stats, 1).await;
    assert_eq!(down.stats.dropped_publish.load(Ordering::Relaxed), 1);
}
