//! Root span per run (deploy/docs/agent-observability-phoenix.md §2). Opened at submit, closed by the
//! done/error event, so it covers queueing and cold start too. Its `traceparent` goes to the task
//! as a NATS header; every replica sees the events, only the one holding the span exports it.

use aura_otel::trace::{span::SpanKind, SpanRecord, Traceparent};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub struct RunSpans {
    open: Mutex<HashMap<String, (Instant, SpanRecord)>>,
    cap: usize,
    stale: Duration,
}

impl RunSpans {
    pub fn new(cap: usize, stale: Duration) -> Self {
        Self { open: Mutex::new(HashMap::new()), cap, stale }
    }

    /// The `traceparent` for the task: the run's root span, a child of the caller's when valid.
    /// When full, the caller's header is passed on untracked.
    pub fn open(&self, task: &Value, incoming: Option<&str>) -> Option<String> {
        let parent = incoming.and_then(Traceparent::parse);
        let run_id = task["run_id"].as_str().filter(|s| !s.is_empty())?;
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if open.len() >= self.cap {
            open.retain(|_, (at, _)| at.elapsed() < self.stale);
            if open.len() >= self.cap {
                return parent.map(|p| p.header());
            }
        }
        let mut span = SpanRecord::start("agent.run", parent.as_ref(), SpanKind::Server);
        span.set("openinference.span.kind", "CHAIN").set("aura.run_id", run_id);
        for (key, attr) in [
            ("/principal/tenant_id", "aura.tenant_id"),
            ("/session_id", "aura.session_id"),
            ("/session_id", "session.id"),
            ("/agent", "aura.agent.name"),
            ("/version", "aura.agent.version"),
        ] {
            if let Some(v) = task.pointer(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                span.set(attr, v);
            }
        }
        let header = span.traceparent().header();
        open.insert(run_id.to_string(), (Instant::now(), span));
        Some(header)
    }

    /// The ended span, if this replica opened it.
    pub fn close(&self, run_id: &str, error: Option<&str>) -> Option<SpanRecord> {
        let (_, mut span) = self.open.lock().unwrap_or_else(|e| e.into_inner()).remove(run_id)?;
        match error {
            Some(code) => {
                span.set("aura.error.code", code).set_error("agent_invoke_error", code);
            }
            None => {
                span.set_ok();
            }
        }
        Some(span.end(false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aura_otel::trace::status::StatusCode;
    use serde_json::json;

    const TP: &str = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

    fn task(run: &str) -> Value {
        json!({"run_id": run, "agent": "a", "version": "1", "session_id": "s1",
               "principal": {"id": "u", "tenant_id": "t1"}})
    }

    fn spans() -> RunSpans {
        RunSpans::new(8, Duration::from_secs(3600))
    }

    #[test]
    fn root_span_without_caller_starts_a_trace() {
        let rs = spans();
        let tp = Traceparent::parse(&rs.open(&task("r1"), None).unwrap()).unwrap();
        let s = rs.close("r1", None).unwrap();
        assert_eq!((s.trace_id.as_str(), s.span_id.as_str()), (tp.trace_id.as_str(), tp.span_id.as_str()));
        assert_eq!(s.parent_span_id, None);
        assert_eq!(s.attributes["aura.tenant_id"], "t1");
        assert_eq!(s.attributes["aura.run_id"], "r1");
        assert_eq!(s.attributes["session.id"], "s1");
        assert_eq!(s.attributes["aura.agent.name"], "a");
        assert_eq!(s.status.as_ref().unwrap().0, StatusCode::Ok);
        assert!(s.end_ns >= s.start_ns);
    }

    #[test]
    fn caller_traceparent_becomes_the_parent_when_valid() {
        let rs = spans();
        let tp = Traceparent::parse(&rs.open(&task("r1"), Some(TP)).unwrap()).unwrap();
        assert_eq!(tp.trace_id, "0af7651916cd43dd8448eb211c80319c");
        assert_eq!(rs.close("r1", None).unwrap().parent_span_id.as_deref(), Some("b7ad6b7169203331"));

        let other = Traceparent::parse(&rs.open(&task("r2"), Some("00-bad")).unwrap()).unwrap();
        assert_ne!(other.trace_id, tp.trace_id);
        assert_eq!(rs.close("r2", None).unwrap().parent_span_id, None);
    }

    #[test]
    fn close_is_once_and_error_is_recorded() {
        let rs = spans();
        rs.open(&task("r1"), None);
        let s = rs.close("r1", Some("function_error")).unwrap();
        assert_eq!(s.status.as_ref().unwrap().0, StatusCode::Error);
        assert_eq!(s.attributes["aura.error.code"], "function_error");
        assert!(rs.close("r1", None).is_none());
        assert!(rs.close("never", None).is_none());
    }

    #[test]
    fn full_table_passes_the_caller_header_on_untracked() {
        let rs = RunSpans::new(1, Duration::from_secs(3600));
        rs.open(&task("r1"), None).unwrap();
        assert_eq!(rs.open(&task("r2"), Some(TP)).as_deref(), Some(TP));
        assert_eq!(rs.open(&task("r3"), None), None);
        assert!(rs.close("r2", None).is_none());

        let stale = RunSpans::new(1, Duration::ZERO);
        stale.open(&task("r1"), None).unwrap();
        assert!(stale.open(&task("r2"), None).is_some());
        assert!(stale.close("r1", None).is_none());
        assert!(stale.close("r2", None).is_some());
    }
}
