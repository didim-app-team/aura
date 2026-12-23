//! Minimal span recording + NATS Core exporter (deploy/docs/agent-observability-phoenix.md §2).
//! Ended spans → bounded channel (full → drop) → per-tenant OTLP `ExportTraceServiceRequest`
//! batches (≤64 spans · ≤512 KiB) → `aura.otel.traces` with header `x-project-name`.
//! Parity: `services/otel/trace.js` · `services/otel/python/aura_otel_trace.py` (same bytes).

use crate::{sanitize_attributes, SanitizeOptions};
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::resource::v1::Resource;
pub use opentelemetry_proto::tonic::trace::v1::{span, status};
use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span, Status};
use prost::Message;
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

pub const SUBJECT: &str = "aura.otel.traces";
pub const PROJECT_HEADER: &str = "x-project-name";
pub const TRACEPARENT_HEADER: &str = "traceparent";
/// Fission Router rewrites `traceparent` with its own unexported span.
pub const AURA_TRACEPARENT_HEADER: &str = "x-aura-traceparent";
pub const MAX_BATCH_SPANS: usize = 64;
pub const MAX_BATCH_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Traceparent {
    pub trace_id: String,
    pub span_id: String,
    pub flags: u8,
}

impl Traceparent {
    pub fn parse(value: &str) -> Option<Self> {
        let v = value.trim().to_ascii_lowercase();
        let parts: Vec<&str> = v.split('-').collect();
        let hex = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit());
        if parts.len() != 4 || parts[0] != "00" || !hex(parts[1], 32) || !hex(parts[2], 16) || !hex(parts[3], 2) {
            return None;
        }
        if parts[1].bytes().all(|b| b == b'0') || parts[2].bytes().all(|b| b == b'0') {
            return None;
        }
        Some(Self {
            trace_id: parts[1].into(),
            span_id: parts[2].into(),
            flags: u8::from_str_radix(parts[3], 16).ok()?,
        })
    }

    pub fn header(&self) -> String {
        format!("00-{}-{}-{:02x}", self.trace_id, self.span_id, self.flags)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SpanEvent {
    pub time_ns: u64,
    pub name: String,
    pub attributes: Map<String, Value>,
}

/// One span. `end` sanitizes attributes with the shared allowlist (§3).
#[derive(Debug, Clone, PartialEq)]
pub struct SpanRecord {
    pub trace_id: String,
    pub span_id: String,
    pub parent_span_id: Option<String>,
    pub name: String,
    pub kind: span::SpanKind,
    pub start_ns: u64,
    pub end_ns: u64,
    pub attributes: Map<String, Value>,
    pub events: Vec<SpanEvent>,
    pub status: Option<(status::StatusCode, String)>,
}

pub fn now_ns() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0)
}

fn random_hex(n: usize) -> String {
    use ring::rand::SecureRandom;
    let mut b = vec![0u8; n];
    if ring::rand::SystemRandom::new().fill(&mut b).is_err() || b.iter().all(|x| *x == 0) {
        b[0] = 1;
    }
    b.iter().map(|x| format!("{x:02x}")).collect()
}

impl SpanRecord {
    /// Child of `parent` when given, else a new trace.
    pub fn start(name: &str, parent: Option<&Traceparent>, kind: span::SpanKind) -> Self {
        Self {
            trace_id: parent.map(|p| p.trace_id.clone()).unwrap_or_else(|| random_hex(16)),
            span_id: random_hex(8),
            parent_span_id: parent.map(|p| p.span_id.clone()),
            name: name.into(),
            kind,
            start_ns: now_ns(),
            end_ns: 0,
            attributes: Map::new(),
            events: vec![],
            status: None,
        }
    }

    pub fn traceparent(&self) -> Traceparent {
        Traceparent { trace_id: self.trace_id.clone(), span_id: self.span_id.clone(), flags: 1 }
    }

    pub fn set(&mut self, key: &str, value: impl Into<Value>) -> &mut Self {
        self.attributes.insert(key.into(), value.into());
        self
    }

    pub fn set_error(&mut self, error_type: &str, message: &str) -> &mut Self {
        let msg: String = message.chars().take(512).collect();
        self.status = Some((status::StatusCode::Error, msg.clone()));
        let mut attrs = Map::new();
        attrs.insert("exception.type".into(), error_type.into());
        attrs.insert("exception.message".into(), msg.into());
        self.events.push(SpanEvent { time_ns: now_ns(), name: "exception".into(), attributes: attrs });
        self
    }

    pub fn set_ok(&mut self) -> &mut Self {
        if self.status.is_none() {
            self.status = Some((status::StatusCode::Ok, String::new()));
        }
        self
    }

    pub fn end(mut self, capture_content: bool) -> Self {
        self.end_ns = now_ns();
        self.attributes = sanitize_attributes(&self.attributes, &SanitizeOptions { capture_content });
        self
    }
}

fn any_value(v: &Value) -> AnyValue {
    let value = match v {
        Value::String(s) => any_value::Value::StringValue(s.clone()),
        Value::Bool(b) => any_value::Value::BoolValue(*b),
        Value::Number(n) if n.is_i64() || n.is_u64() => any_value::Value::IntValue(n.as_i64().unwrap_or(i64::MAX)),
        Value::Number(n) => any_value::Value::DoubleValue(n.as_f64().unwrap_or(0.0)),
        other => any_value::Value::StringValue(other.to_string()),
    };
    AnyValue { value: Some(value) }
}

fn key_values(attrs: &Map<String, Value>) -> Vec<KeyValue> {
    let sorted: BTreeMap<&String, &Value> = attrs.iter().collect();
    sorted
        .into_iter()
        .map(|(k, v)| KeyValue { key: k.clone(), value: Some(any_value(v)), ..Default::default() })
        .collect()
}

fn hex_bytes(s: &str) -> Vec<u8> {
    (0..s.len() / 2).filter_map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok()).collect()
}

pub fn to_proto(s: &SpanRecord) -> Span {
    Span {
        trace_id: hex_bytes(&s.trace_id),
        span_id: hex_bytes(&s.span_id),
        parent_span_id: s.parent_span_id.as_deref().map(hex_bytes).unwrap_or_default(),
        name: s.name.clone(),
        kind: s.kind as i32,
        start_time_unix_nano: s.start_ns,
        end_time_unix_nano: s.end_ns,
        attributes: key_values(&s.attributes),
        events: s
            .events
            .iter()
            .map(|e| span::Event {
                time_unix_nano: e.time_ns,
                name: e.name.clone(),
                attributes: key_values(&e.attributes),
                ..Default::default()
            })
            .collect(),
        status: s.status.as_ref().map(|(code, message)| Status { code: *code as i32, message: message.clone() }),
        ..Default::default()
    }
}

fn wrap(service: &str, spans: Vec<Span>) -> ExportTraceServiceRequest {
    let mut svc = Map::new();
    svc.insert("service.name".into(), service.into());
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource { attributes: key_values(&svc), ..Default::default() }),
            scope_spans: vec![ScopeSpans {
                scope: Some(InstrumentationScope { name: "aura".into(), ..Default::default() }),
                spans,
                ..Default::default()
            }],
            ..Default::default()
        }],
    }
}

/// Requests of ≤`max_spans` spans and ≤`max_bytes` bytes; returns (payloads, dropped oversized).
pub fn encode_requests(spans: &[SpanRecord], service: &str, max_spans: usize, max_bytes: usize) -> (Vec<Vec<u8>>, u64) {
    let overhead = wrap(service, vec![]).encoded_len() + 16;
    let (mut out, mut oversized) = (vec![], 0);
    let (mut cur, mut cur_bytes) = (vec![], overhead);
    for s in spans {
        let p = to_proto(s);
        let cost = p.encoded_len() + 6;
        if overhead + cost > max_bytes {
            oversized += 1;
            continue;
        }
        if cur.len() >= max_spans || cur_bytes + cost > max_bytes {
            out.push(wrap(service, std::mem::take(&mut cur)).encode_to_vec());
            cur_bytes = overhead;
        }
        cur.push(p);
        cur_bytes += cost;
    }
    if !cur.is_empty() {
        out.push(wrap(service, cur).encode_to_vec());
    }
    (out, oversized)
}

pub trait Publisher: Send + Sync + 'static {
    fn publish(&self, project: &str, payload: Vec<u8>) -> impl Future<Output = Result<(), String>> + Send;
}

impl Publisher for async_nats::Client {
    async fn publish(&self, project: &str, payload: Vec<u8>) -> Result<(), String> {
        let mut headers = async_nats::HeaderMap::new();
        headers.insert(PROJECT_HEADER, project);
        self.publish_with_headers(SUBJECT, headers, payload.into()).await.map_err(|e| e.to_string())
    }
}

#[derive(Debug, Default)]
pub struct ExportStats {
    pub recorded: AtomicU64,
    pub published: AtomicU64,
    pub dropped_full: AtomicU64,
    pub dropped_no_tenant: AtomicU64,
    pub dropped_oversized: AtomicU64,
    pub dropped_publish: AtomicU64,
}

/// Cheap to clone; `record` never blocks.
#[derive(Clone)]
pub struct Exporter {
    tx: mpsc::Sender<SpanRecord>,
    pub stats: Arc<ExportStats>,
}

impl Exporter {
    pub fn spawn<P: Publisher>(publisher: P, service: &str, capacity: usize, flush_every: Duration) -> Self {
        let (tx, mut rx) = mpsc::channel::<SpanRecord>(capacity.max(1));
        let stats = Arc::new(ExportStats::default());
        let (st, service) = (stats.clone(), service.to_string());
        tokio::spawn(async move {
            let mut buf: Vec<SpanRecord> = vec![];
            let mut tick = tokio::time::interval(flush_every);
            loop {
                let (closed, ticked) = tokio::select! {
                    msg = rx.recv() => match msg {
                        Some(s) => { buf.push(s); (false, false) }
                        None => (true, false),
                    },
                    _ = tick.tick() => (false, true),
                };
                if !buf.is_empty() && (closed || ticked || buf.len() >= MAX_BATCH_SPANS) {
                    flush(&publisher, &service, std::mem::take(&mut buf), &st).await;
                }
                if closed {
                    return;
                }
            }
        });
        Self { tx, stats }
    }

    pub fn record(&self, span: SpanRecord) {
        self.stats.recorded.fetch_add(1, Ordering::Relaxed);
        if self.tx.try_send(span).is_err() {
            self.stats.dropped_full.fetch_add(1, Ordering::Relaxed);
        }
    }
}

async fn flush<P: Publisher>(publisher: &P, service: &str, spans: Vec<SpanRecord>, st: &ExportStats) {
    let mut by_tenant: BTreeMap<String, Vec<SpanRecord>> = BTreeMap::new();
    for s in spans {
        match s.attributes.get("aura.tenant_id").and_then(Value::as_str).filter(|t| !t.is_empty()) {
            Some(t) => by_tenant.entry(t.to_string()).or_default().push(s),
            None => {
                st.dropped_no_tenant.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
    for (tenant, spans) in by_tenant {
        let (payloads, oversized) = encode_requests(&spans, service, MAX_BATCH_SPANS, MAX_BATCH_BYTES);
        st.dropped_oversized.fetch_add(oversized, Ordering::Relaxed);
        for p in payloads {
            let counter = match publisher.publish(&tenant, p).await {
                Ok(()) => &st.published,
                Err(_) => &st.dropped_publish,
            };
            counter.fetch_add(1, Ordering::Relaxed);
        }
    }
}

#[cfg(test)]
mod tests;
