use super::*;
use opentelemetry_proto::tonic::common::v1::{ArrayValue, KeyValueList};
use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Status};
use serde_json::json;

pub(crate) fn kv(key: &str, v: any_value::Value) -> KeyValue {
    KeyValue { key: key.into(), value: Some(AnyValue { value: Some(v) }), ..Default::default() }
}

pub(crate) fn s(key: &str, v: &str) -> KeyValue {
    kv(key, any_value::Value::StringValue(v.into()))
}

pub(crate) fn i(key: &str, v: i64) -> KeyValue {
    kv(key, any_value::Value::IntValue(v))
}

pub(crate) fn span(trace: u8, id: u8, parent: Option<u8>, attrs: Vec<KeyValue>) -> Span {
    Span {
        trace_id: vec![trace; 16],
        span_id: vec![id; 8],
        parent_span_id: parent.map(|p| vec![p; 8]).unwrap_or_default(),
        name: format!("span-{id}"),
        start_time_unix_nano: 1_766_000_000_123_456_789,
        end_time_unix_nano: 1_766_000_001_000_000_000,
        attributes: attrs,
        ..Default::default()
    }
}

pub(crate) fn request(spans: Vec<Span>) -> ExportTraceServiceRequest {
    ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            scope_spans: vec![ScopeSpans { spans, ..Default::default() }],
            ..Default::default()
        }],
    }
}

fn one(sp: Span) -> SpanRow {
    let rows = decode_request(&request(vec![sp]));
    assert_eq!(rows.len(), 1);
    rows.into_iter().next().unwrap()
}

#[test]
fn ids_are_lower_hex_and_root_has_no_parent() {
    let r = one(span(0xab, 0x0c, None, vec![]));
    assert_eq!(r.trace_id, "ab".repeat(16));
    assert_eq!(r.span_id, "0c".repeat(8));
    assert_eq!(r.parent_id, None);
    let c = one(span(1, 2, Some(3), vec![]));
    assert_eq!(c.parent_id.as_deref(), Some("0303030303030303"));
}

#[test]
fn spans_without_ids_are_skipped() {
    let mut sp = span(1, 2, None, vec![]);
    sp.span_id.clear();
    assert!(decode_request(&request(vec![sp])).is_empty());
}

#[test]
fn times_keep_microseconds() {
    let r = one(span(1, 2, None, vec![]));
    assert_eq!(r.start_time.timestamp_micros(), 1_766_000_000_123_457);
    assert_eq!(iso(r.end_time), "2025-12-17T19:33:21+00:00");
    assert_eq!(iso(r.start_time), "2025-12-17T19:33:20.123457+00:00");
}

#[test]
fn attributes_are_unflattened_like_phoenix() {
    let r = one(span(
        1,
        2,
        None,
        vec![
            s("openinference.span.kind", "LLM"),
            s("llm.model_name", "qwen"),
            i("llm.token_count.prompt", 10),
            s("llm.token_count.completion", "7"),
            s("llm.input_messages.0.message.role", "user"),
            s("llm.input_messages.1.message.role", "assistant"),
            s("aura.tenant_id", "t1"),
        ],
    ));
    assert_eq!(
        r.attributes,
        json!({
            "openinference": {"span": {"kind": "LLM"}},
            "llm": {
                "model_name": "qwen",
                "token_count": {"prompt": 10, "completion": 7},
                "input_messages": [
                    {"message": {"role": "user"}},
                    {"message": {"role": "assistant"}}
                ]
            },
            "aura": {"tenant_id": "t1"}
        })
    );
    assert_eq!(r.span_kind, "LLM");
    assert_eq!(r.llm_token_count_prompt, Some(10));
    assert_eq!(r.llm_token_count_completion, Some(7));
}

#[test]
fn token_counts_only_for_llm_spans() {
    let r = one(span(1, 2, None, vec![s("openinference.span.kind", "agent"), i("llm.token_count.prompt", 5)]));
    assert_eq!(r.span_kind, "AGENT");
    assert_eq!(r.llm_token_count_prompt, None);
    let llm = one(span(1, 3, None, vec![s("openinference.span.kind", "LLM")]));
    assert_eq!((llm.llm_token_count_prompt, llm.llm_token_count_completion), (Some(0), Some(0)));
}

#[test]
fn unknown_or_missing_kind_is_unknown() {
    assert_eq!(one(span(1, 2, None, vec![])).span_kind, "UNKNOWN");
    assert_eq!(one(span(1, 2, None, vec![s("openinference.span.kind", "bogus")])).span_kind, "UNKNOWN");
}

#[test]
fn numeric_leaf_keys_stay_dict_keys() {
    let r = one(span(1, 2, None, vec![s("a.0", "x"), s("a.1", "y")]));
    assert_eq!(r.attributes, json!({"a": {"0": "x", "1": "y"}}));
}

#[test]
fn value_and_children_coexist_as_dotted_keys() {
    let r = one(span(1, 2, None, vec![s("a", "v"), s("a.b", "w")]));
    assert_eq!(r.attributes, json!({"a": "v", "a.b": "w"}));
}

#[test]
fn json_string_attributes_are_parsed() {
    let r = one(span(
        1,
        2,
        None,
        vec![s("metadata", r#"{"k":1}"#), s("tool.parameters", "not json"), s("llm.prompt_template.variables", "null")],
    ));
    assert_eq!(r.attributes, json!({"metadata": {"k": 1}, "tool": {"parameters": "not json"}}));
}

#[test]
fn non_string_input_value_is_json_encoded() {
    let list = any_value::Value::KvlistValue(KeyValueList { values: vec![s("q", "hi")] });
    let r = one(span(1, 2, None, vec![kv("input.value", list)]));
    assert_eq!(r.attributes, json!({"input": {"value": r#"{"q":"hi"}"#, "mime_type": "application/json"}}));
    let arr = any_value::Value::ArrayValue(ArrayValue { values: vec![] });
    let empty = one(span(1, 2, None, vec![kv("input.value", arr)]));
    assert_eq!(empty.attributes, json!({"input": {"value": []}}));
}

#[test]
fn session_id_is_trimmed_and_optional() {
    assert_eq!(one(span(1, 2, None, vec![s("session.id", "  s-1 ")])).session_id.as_deref(), Some("s-1"));
    assert_eq!(one(span(1, 2, None, vec![s("session.id", "  ")])).session_id, None);
}

#[test]
fn status_and_error_events() {
    let mut sp = span(1, 2, None, vec![]);
    sp.status = Some(Status { code: StatusCode::Error as i32, message: "boom".into() });
    sp.events = vec![Event {
        name: "exception".into(),
        time_unix_nano: 1_766_000_000_500_000_000,
        attributes: vec![s("exception.type", "ValueError"), s("other", "dropped")],
        ..Default::default()
    }];
    let r = one(sp);
    assert!(r.is_error());
    assert_eq!(r.status_message, "boom");
    assert_eq!(
        r.events,
        json!([{
            "name": "exception",
            "timestamp": "2025-12-17T19:33:20.500000+00:00",
            "attributes": {"exception.type": "ValueError", "exception.message": ""}
        }])
    );
}

#[test]
fn nul_is_replaced_in_descriptive_values() {
    let mut sp = span(1, 2, None, vec![s("k", "a\0b")]);
    sp.name = "n\0".into();
    let r = one(sp);
    assert_eq!(r.name, "n\u{fffd}");
    assert_eq!(r.attributes, json!({"k": "a\u{fffd}b"}));
}

#[test]
fn payload_roundtrip_and_garbage() {
    let bytes = request(vec![span(1, 2, None, vec![])]).encode_to_vec();
    assert_eq!(decode_payload(&bytes).unwrap().len(), 1);
    assert!(decode_payload(b"\xff\xff\xff").is_err());
}

#[test]
fn project_names() {
    assert!(valid_project_name("0193f2a1-7b7e-7c00-8000-000000000001"));
    assert!(!valid_project_name(""));
    assert!(!valid_project_name("a b"));
    assert!(!valid_project_name(&"x".repeat(129)));
}

/// Bytes written by the Node and Python exporters (services/otel/testdata) decode as intended.
#[test]
fn exporter_fixture_from_node_and_python_decodes() {
    let rows = decode_payload(include_bytes!("../../../otel/testdata/otlp-spans.bin")).unwrap();
    assert_eq!(rows.len(), 2);
    let (root, llm) = (&rows[0], &rows[1]);
    assert_eq!((root.name.as_str(), root.span_kind.as_str(), root.status_code), ("agent.run", "AGENT", "OK"));
    assert_eq!(root.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(root.parent_id, None);
    assert_eq!(root.session_id.as_deref(), Some("sess-1"));
    assert_eq!(root.attributes["aura"]["agent"]["name"], "helper");
    assert_eq!(iso(root.start_time), "2025-12-17T19:33:20.123457+00:00");
    assert_eq!(root.llm_token_count_prompt, None);

    assert_eq!(llm.parent_id.as_deref(), Some("00f067aa0ba902b7"));
    assert_eq!((llm.span_kind.as_str(), llm.status_code), ("LLM", "ERROR"));
    assert_eq!(llm.status_message, "upstream timeout");
    assert_eq!((llm.llm_token_count_prompt, llm.llm_token_count_completion), (Some(120), Some(34)));
    assert_eq!(llm.attributes["llm"]["tpot_ms"], json!(12.5));
    assert_eq!(llm.attributes["llm"]["engine"]["kv_cache_usage_ratio"], json!(0.42));
    assert_eq!(llm.attributes["aura"]["llm"]["cache_hit"], json!(false));
    assert_eq!(llm.events[0]["name"], "exception");
    assert_eq!(llm.events[0]["attributes"]["exception.message"], "slow 한글");
}
