//! OTLP `ExportTraceServiceRequest` → Phoenix span rows.
//! Mirrors Phoenix 23.2.0 `phoenix.trace.otel.decode_otlp_span` and the value rules of
//! `phoenix.db.insertion.span.insert_span` (minus `gen_ai.*` synthesis).

use chrono::{DateTime, TimeZone, Utc};
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::trace::v1::{span::Event, status::StatusCode, Span};
use prost::Message;
use serde_json::{Map, Number, Value};
use std::collections::{BTreeSet, HashMap};

const SPAN_KINDS: [&str; 12] = [
    "TOOL", "CHAIN", "LLM", "PROMPT", "RETRIEVER", "EMBEDDING", "AGENT", "RERANKER", "EVALUATOR",
    "GUARDRAIL", "DECISION", "UNKNOWN",
];
const INT_COERCED_KEYS: [&str; 5] = [
    "llm.token_count.prompt",
    "llm.token_count.completion",
    "llm.token_count.total",
    "decision.token_count.input",
    "decision.token_count.output",
];
const JSON_STRING_SUFFIXES: [&str; 4] = [
    "document.metadata",
    "llm.prompt_template.variables",
    "metadata",
    "tool.parameters",
];
const EXCEPTION_KEYS: [&str; 4] = [
    "exception.type",
    "exception.message",
    "exception.escaped",
    "exception.stacktrace",
];

/// One row of `spans` plus what the trace/session rows need.
#[derive(Debug, Clone, PartialEq)]
pub struct SpanRow {
    pub trace_id: String,
    pub span_id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub span_kind: String,
    pub start_time: DateTime<Utc>,
    pub end_time: DateTime<Utc>,
    pub attributes: Value,
    pub events: Value,
    pub status_code: &'static str,
    pub status_message: String,
    pub session_id: Option<String>,
    pub llm_token_count_prompt: Option<i32>,
    pub llm_token_count_completion: Option<i32>,
}

impl SpanRow {
    pub fn is_error(&self) -> bool {
        self.status_code == "ERROR"
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum DecodeError {
    #[error("protobuf:{0}")]
    Protobuf(String),
}

pub fn decode_payload(payload: &[u8]) -> Result<Vec<SpanRow>, DecodeError> {
    let req = ExportTraceServiceRequest::decode(payload)
        .map_err(|e| DecodeError::Protobuf(e.to_string()))?;
    Ok(decode_request(&req))
}

/// Spans without a trace or span id are skipped — Phoenix cannot store them either.
pub fn decode_request(req: &ExportTraceServiceRequest) -> Vec<SpanRow> {
    req.resource_spans
        .iter()
        .flat_map(|rs| rs.scope_spans.iter())
        .flat_map(|ss| ss.spans.iter())
        .filter_map(decode_span)
        .collect()
}

/// `x-project-name` header = tenant id. Phoenix accepts any string; we keep it to id-like text.
pub fn valid_project_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn decode_span(span: &Span) -> Option<SpanRow> {
    let trace_id = hex_id(&span.trace_id)?;
    let span_id = hex_id(&span.span_id)?;
    let parent_id = hex_id(&span.parent_span_id);

    let raw: Vec<(String, Value)> = span
        .attributes
        .iter()
        .filter_map(|kv| Some((kv.key.clone(), decode_value(kv.value.as_ref()?)?)))
        .map(|(k, v)| {
            let v = if INT_COERCED_KEYS.contains(&k.as_str()) { coerce_int(v) } else { v };
            (k, v)
        })
        .filter_map(load_json_string)
        .collect();
    let raw_lookup: HashMap<&str, &Value> = raw.iter().map(|(k, v)| (k.as_str(), v)).collect();
    let span_kind = span_kind(raw_lookup.get("openinference.span.kind").copied());
    let session_id = raw_lookup
        .get("session.id")
        .map(|v| scalar_to_string(v).trim().to_string())
        .filter(|s| !s.is_empty());
    let (prompt, completion) = if span_kind == "LLM" {
        (
            Some(token_count(raw_lookup.get("llm.token_count.prompt").copied())),
            Some(token_count(raw_lookup.get("llm.token_count.completion").copied())),
        )
    } else {
        (None, None)
    };

    let mut attributes = unflatten(raw);
    json_encode_input_value(&mut attributes);
    replace_nul(&mut attributes);

    let (status_code, status_message) = match span.status.as_ref() {
        Some(s) if s.code == StatusCode::Ok as i32 => ("OK", s.message.clone()),
        Some(s) if s.code == StatusCode::Error as i32 => ("ERROR", s.message.clone()),
        Some(s) => ("UNSET", s.message.clone()),
        None => ("UNSET", String::new()),
    };
    let mut events = Value::Array(span.events.iter().map(decode_event).collect());
    replace_nul(&mut events);

    Some(SpanRow {
        trace_id,
        span_id,
        parent_id,
        name: span.name.replace('\0', "\u{fffd}"),
        span_kind: span_kind.to_string(),
        start_time: unix_nano(span.start_time_unix_nano),
        end_time: unix_nano(span.end_time_unix_nano),
        attributes,
        events,
        status_code,
        status_message: status_message.replace('\0', "\u{fffd}"),
        session_id,
        llm_token_count_prompt: prompt,
        llm_token_count_completion: completion,
    })
}

fn hex_id(id: &[u8]) -> Option<String> {
    if id.is_empty() {
        return None;
    }
    Some(id.iter().map(|b| format!("{b:02x}")).collect())
}

/// Phoenix divides by 1e9 as a float; PostgreSQL keeps microseconds.
fn unix_nano(ns: u64) -> DateTime<Utc> {
    let micros = ((ns as f64) / 1e3).round() as i64;
    Utc.timestamp_micros(micros).single().unwrap_or_default()
}

fn decode_value(v: &AnyValue) -> Option<Value> {
    match v.value.as_ref()? {
        any_value::Value::StringValue(s) => Some(Value::String(s.clone())),
        any_value::Value::BoolValue(b) => Some(Value::Bool(*b)),
        any_value::Value::IntValue(i) => Some(Value::Number((*i).into())),
        any_value::Value::DoubleValue(d) => Number::from_f64(*d).map(Value::Number),
        any_value::Value::ArrayValue(a) => Some(Value::Array(
            a.values.iter().map(|x| decode_value(x).unwrap_or(Value::Null)).collect(),
        )),
        any_value::Value::KvlistValue(kv) => Some(Value::Object(decode_kvs(&kv.values))),
        // orjson cannot store raw bytes either; Phoenix rejects such spans.
        any_value::Value::BytesValue(_) => None,
        // Profiles string-table reference; never on span attributes (Phoenix → None).
        any_value::Value::StringValueStrindex(_) => None,
    }
}

fn decode_kvs(kvs: &[KeyValue]) -> Map<String, Value> {
    kvs.iter()
        .map(|kv| {
            let v = kv.value.as_ref().and_then(decode_value).unwrap_or(Value::Null);
            (kv.key.clone(), v)
        })
        .collect()
}

fn coerce_int(v: Value) -> Value {
    let parsed = match &v {
        Value::String(s) => s.trim().parse::<i64>().ok(),
        Value::Number(n) if n.is_f64() => n.as_f64().filter(|f| f.is_finite()).map(|f| f.trunc() as i64),
        Value::Bool(b) => Some(i64::from(*b)),
        _ => None,
    };
    parsed.map(|i| Value::Number(i.into())).unwrap_or(v)
}

fn load_json_string((key, value): (String, Value)) -> Option<(String, Value)> {
    if !JSON_STRING_SUFFIXES.iter().any(|s| key.ends_with(s)) {
        return Some((key, value));
    }
    let Value::String(s) = &value else {
        return Some((key, value));
    };
    match serde_json::from_str::<Value>(s) {
        Ok(Value::Null) => None,
        Ok(parsed) => Some((key, parsed)),
        Err(_) => Some((key, value)),
    }
}

fn span_kind(v: Option<&Value>) -> &'static str {
    let Some(Value::String(s)) = v else {
        return "UNKNOWN";
    };
    let upper = if s.is_ascii() { s.to_ascii_uppercase() } else { s.clone() };
    SPAN_KINDS.iter().find(|k| **k == upper).copied().unwrap_or("UNKNOWN")
}

fn token_count(v: Option<&Value>) -> i32 {
    match v {
        Some(Value::Number(n)) => n.as_i64().map(|i| i.clamp(0, i32::MAX as i64) as i32).unwrap_or(0),
        _ => 0,
    }
}

fn scalar_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn json_encode_input_value(attrs: &mut Value) {
    let Some(input) = attrs.get_mut("input").and_then(Value::as_object_mut) else {
        return;
    };
    let Some(v) = input.get("value") else {
        return;
    };
    let truthy = match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(_) => return,
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    };
    if truthy {
        let encoded = v.to_string();
        input.insert("value".into(), Value::String(encoded));
        input.insert("mime_type".into(), Value::String("application/json".into()));
    }
}

fn decode_event(e: &Event) -> Value {
    let mut attrs = decode_kvs(&e.attributes);
    if e.name == "exception" {
        if !matches!(attrs.get("exception.message"), Some(Value::String(s)) if !s.is_empty()) {
            attrs.insert("exception.message".into(), Value::String(String::new()));
        }
        attrs.retain(|k, v| EXCEPTION_KEYS.contains(&k.as_str()) && !v.is_null());
    }
    let mut ev = Map::new();
    ev.insert("name".into(), Value::String(e.name.clone()));
    ev.insert("timestamp".into(), Value::String(iso(unix_nano(e.time_unix_nano))));
    ev.insert("attributes".into(), Value::Object(attrs));
    Value::Object(ev)
}

/// orjson's datetime form: microseconds only when non-zero, `+00:00` offset.
pub fn iso(t: DateTime<Utc>) -> String {
    if t.timestamp_subsec_micros() == 0 {
        t.format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
    } else {
        t.format("%Y-%m-%dT%H:%M:%S%.6f+00:00").to_string()
    }
}

fn replace_nul(v: &mut Value) {
    match v {
        Value::String(s) if s.contains('\0') => *s = s.replace('\0', "\u{fffd}"),
        Value::Array(a) => a.iter_mut().for_each(replace_nul),
        Value::Object(o) => o.values_mut().for_each(replace_nul),
        _ => {}
    }
}

// --- unflatten: Phoenix `_Trie` / `_walk` ---------------------------------------------------

#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Seg {
    Int(u64),
    Str(String),
}

impl Seg {
    fn key(&self) -> String {
        match self {
            Seg::Int(i) => i.to_string(),
            Seg::Str(s) => s.clone(),
        }
    }
}

#[derive(Default)]
struct Trie {
    value: Option<Value>,
    indices: BTreeSet<u64>,
    branches: Vec<Seg>,
    children: HashMap<Seg, Trie>,
}

impl Trie {
    fn child(&mut self, seg: Seg) -> &mut Trie {
        self.children.entry(seg).or_default()
    }

    fn set_value(&mut self, v: Value) {
        self.value = Some(v);
        let idx: Vec<u64> = std::mem::take(&mut self.indices).into_iter().collect();
        for i in idx {
            self.add_branch_seg(Seg::Int(i));
        }
    }

    fn add_branch_seg(&mut self, seg: Seg) {
        if !self.branches.contains(&seg) {
            self.branches.push(seg);
        }
    }

    fn add_index(&mut self, i: u64) -> &mut Trie {
        if self.value.is_some() {
            self.add_branch_seg(Seg::Int(i));
        } else if !self.branches.contains(&Seg::Int(i)) {
            self.indices.insert(i);
        }
        self.child(Seg::Int(i))
    }

    fn add_branch(&mut self, seg: Seg) -> &mut Trie {
        if let Seg::Int(i) = seg {
            self.indices.remove(&i);
        }
        self.add_branch_seg(seg.clone());
        self.child(seg)
    }
}

fn unflatten(pairs: Vec<(String, Value)>) -> Value {
    let mut root = Trie::default();
    for (key, value) in pairs {
        if value.is_null() {
            continue;
        }
        let mut t = &mut root;
        let mut rest = key.as_str();
        loop {
            let (prefix, suffix) = match rest.split_once('.') {
                Some((p, s)) => (p.trim(), Some(s)),
                None => (rest.trim(), None),
            };
            t = if !prefix.is_empty() && prefix.bytes().all(|b| b.is_ascii_digit()) {
                let i: u64 = prefix.parse().unwrap_or(u64::MAX);
                if suffix.is_some() { t.add_index(i) } else { t.add_branch(Seg::Int(i)) }
            } else {
                t.add_branch(Seg::Str(prefix.to_string()))
            };
            match suffix {
                Some(s) => rest = s,
                None => break,
            }
        }
        t.set_value(value);
    }
    let mut out = Map::new();
    walk(&root, "", &mut out);
    Value::Object(out)
}

fn walk(t: &Trie, prefix: &str, out: &mut Map<String, Value>) {
    if let Some(v) = &t.value {
        out.insert(prefix.to_string(), v.clone());
    } else if !prefix.is_empty() && !t.indices.is_empty() {
        let items = t
            .indices
            .iter()
            .map(|i| {
                let mut m = Map::new();
                walk(&t.children[&Seg::Int(*i)], "", &mut m);
                Value::Object(m)
            })
            .collect();
        out.insert(prefix.to_string(), Value::Array(items));
    } else if !t.indices.is_empty() {
        for i in &t.indices {
            walk(&t.children[&Seg::Int(*i)], &i.to_string(), out);
        }
    } else if !prefix.is_empty() {
        let mut m = Map::new();
        walk(t, "", &mut m);
        out.insert(prefix.to_string(), Value::Object(m));
        return;
    }
    for b in &t.branches {
        let np = if prefix.is_empty() { b.key() } else { format!("{prefix}.{}", b.key()) };
        walk(&t.children[b], &np, out);
    }
}

#[cfg(test)]
pub(crate) mod tests;
