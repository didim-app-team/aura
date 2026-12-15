//! `stream: true` — content deltas, fallback only before the first delta, SSE accumulator.

use crate::*;
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

fn body() -> serde_json::Value {
    json!({"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]})
}

fn run(providers: &[Box<dyn ChatProvider>], deltas: &mut Vec<String>) -> ChatResult {
    let billing = BillingStore::default();
    chat_completions_stream(
        "t1",
        &body(),
        None,
        &HashMap::new(),
        providers,
        &billing,
        None,
        None,
        None,
        None,
        &mut |d: &str| deltas.push(d.to_string()),
    )
}

/// Emits `parts` as deltas, then fails or succeeds.
struct PartsProvider {
    id: String,
    parts: Vec<&'static str>,
    fail_after: bool,
    called: Arc<AtomicBool>,
}

impl ChatProvider for PartsProvider {
    fn id(&self) -> &str {
        &self.id
    }
    fn complete(&self, model: &str, _m: &[serde_json::Value], _e: &serde_json::Value) -> ProviderOutcome {
        ProviderOutcome::Ok(ProviderResponse::text("x", model, &self.parts.concat(), &self.id))
    }
    fn complete_stream(
        &self,
        model: &str,
        _m: &[serde_json::Value],
        _e: &serde_json::Value,
        on_delta: &mut dyn FnMut(&str),
    ) -> ProviderOutcome {
        self.called.store(true, Ordering::SeqCst);
        for p in &self.parts {
            on_delta(p);
        }
        if self.fail_after {
            return ProviderOutcome::Err {
                code: "provider_stream".into(),
                message: "reset".into(),
            };
        }
        ProviderOutcome::Ok(ProviderResponse::text("x", model, &self.parts.concat(), &self.id))
    }
}

fn parts(id: &str, parts: Vec<&'static str>, fail_after: bool) -> (Box<dyn ChatProvider>, Arc<AtomicBool>) {
    let called = Arc::new(AtomicBool::new(false));
    (
        Box::new(PartsProvider {
            id: id.into(),
            parts,
            fail_after,
            called: called.clone(),
        }),
        called,
    )
}

#[test]
fn stream_emits_deltas_and_final_body() {
    let (p, _) = parts("a", vec!["안녕", "하세요"], false);
    let mut deltas = Vec::new();
    let out = run(&[p], &mut deltas);
    assert_eq!(out.status, 200);
    assert_eq!(deltas, vec!["안녕", "하세요"]);
    assert_eq!(out.body["choices"][0]["message"]["content"], "안녕하세요");
    assert_eq!(out.body["aura"]["fallback_used"], false);
}

#[test]
fn non_streaming_provider_sends_one_delta() {
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(StubProvider::ok("s", "stub reply"))];
    let mut deltas = Vec::new();
    let out = run(&providers, &mut deltas);
    assert_eq!(out.status, 200);
    assert_eq!(deltas, vec!["stub reply"]);
}

#[test]
fn falls_back_when_first_provider_fails_before_any_delta() {
    let (b, _) = parts("b", vec!["ok"], false);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(StubProvider::fail("a")), b];
    let mut deltas = Vec::new();
    let out = run(&providers, &mut deltas);
    assert_eq!(out.status, 200);
    assert_eq!(deltas, vec!["ok"]);
    assert_eq!(out.body["aura"]["fallback_used"], true);
}

#[test]
fn no_fallback_after_first_delta() {
    let (a, _) = parts("a", vec!["par"], true);
    let (b, b_called) = parts("b", vec!["other"], false);
    let mut deltas = Vec::new();
    let out = run(&[a, b], &mut deltas);
    assert_eq!(out.status, 502);
    assert_eq!(out.body["error"], "stream_interrupted");
    assert_eq!(deltas, vec!["par"]);
    assert!(!b_called.load(Ordering::SeqCst), "must not mix two providers in one answer");
}

#[test]
fn accumulator_assembles_content_tool_calls_and_usage() {
    let mut acc = StreamAccumulator::default();
    let lines = [
        r#"data: {"id":"c1","model":"gemma","choices":[{"index":0,"delta":{"role":"assistant","content":"서"}}]}"#,
        "",
        r#"data: {"id":"c1","choices":[{"index":0,"delta":{"content":"울"}}]}"#,
        r#"data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"weather","arguments":"{\"lat"}}]}}]}"#,
        r#"data: {"id":"c1","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\":1}"}}]}}]}"#,
        r#"data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}"#,
        r#"data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":7}}"#,
        "data: [DONE]",
    ];
    let mut deltas = Vec::new();
    for l in lines {
        if let Some(d) = acc.push_line(l) {
            deltas.push(d);
        }
    }
    assert!(acc.done);
    assert_eq!(deltas, vec!["서", "울"]);
    let r = acc.finish("ollama", "fallback-model");
    assert_eq!(r.content, "서울");
    assert_eq!(r.model, "gemma");
    assert_eq!(r.finish_reason, "tool_calls");
    assert_eq!((r.prompt_tokens, r.completion_tokens), (5, 7));
    let tc = r.tool_calls.expect("tool calls");
    assert_eq!(tc[0]["id"], "call_1");
    assert_eq!(tc[0]["function"]["name"], "weather");
    assert_eq!(tc[0]["function"]["arguments"], "{\"lat\":1}");
}
