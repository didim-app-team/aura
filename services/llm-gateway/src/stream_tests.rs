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
        &|| false,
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
        _gone: &dyn Fn() -> bool,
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
    assert_eq!(deltas.concat(), "stub reply");
    assert_eq!(out.body["choices"][0]["message"]["content"], "stub reply");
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

/// Real provider client against a local HTTP server that sends one canned reply per connection.
mod over_http {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::time::{Duration, Instant};

    const OK: &str = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"good\"}}]}\n\ndata: [DONE]\n\n";

    /// All of it: closing with unread data resets the connection and loses the reply.
    fn read_request(s: &mut TcpStream) {
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = s.read(&mut buf).unwrap();
            got.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&got).to_lowercase();
            let Some((head, body)) = text.split_once("\r\n\r\n") else { continue };
            let len = head.split("content-length: ").nth(1).and_then(|l| l.lines().next()).map(|l| l.trim().parse::<usize>().unwrap());
            if n == 0 || len.map_or(body.ends_with("0\r\n\r\n"), |l| body.len() >= l) {
                return;
            }
        }
    }

    fn serve(replies: Vec<(&'static str, String)>) -> Vec<Box<dyn ChatProvider>> {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", l.local_addr().unwrap());
        std::thread::spawn(move || {
            for (ctype, body) in replies {
                let (mut s, _) = l.accept().unwrap();
                read_request(&mut s);
                let _ = write!(s, "HTTP/1.1 200 OK\r\ncontent-type: {ctype}\r\nconnection: close\r\n\r\n{body}");
            }
        });
        vec![Box::new(OpenAiCompatProvider::new("p", &url, None, None))]
    }

    fn cache() -> ResponseCache {
        ResponseCache::with_default_ttl(Arc::new(|| 0))
    }

    fn call(providers: &[Box<dyn ChatProvider>], cache: &ResponseCache, billing: &BillingStore) -> ChatResult {
        chat_completions_stream(
            "t1", &body(), None, &HashMap::new(), providers, billing, None, None, Some(cache), None,
            &mut |_: &str| {}, &|| false,
        )
    }

    #[test]
    fn a_broken_stream_is_an_error_and_not_cached() {
        let part = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"par\"}}]}\n\n";
        for (broken, error) in [
            (format!("{part}data: {{\"error\":{{\"message\":\"out of memory\"}}}}\n\ndata: [DONE]\n\n"), "stream_interrupted"),
            (format!("{part}data: {{\"object\":\"error\",\"message\":\"bad\"}}\n\ndata: [DONE]\n\n"), "stream_interrupted"),
            (part.to_string(), "stream_interrupted"),
            ("data: {\"error\":\"model not loaded\"}\n\n".to_string(), "all_providers_failed"),
        ] {
            let providers = serve(vec![("text/event-stream", broken.clone()), ("text/event-stream", OK.into())]);
            let (cache, billing) = (cache(), BillingStore::default());
            let out = call(&providers, &cache, &billing);
            assert_eq!((out.status, &out.body["error"]), (502, &json!(error)), "{broken}");
            let again = call(&providers, &cache, &billing);
            assert_eq!(again.body["choices"][0]["message"]["content"], "good", "{broken}");
        }
    }

    #[test]
    fn a_stream_without_done_is_complete_once_it_said_why_it_ended() {
        let whole = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":\"stop\"}]}\n\n";
        let out = call(&serve(vec![("text/event-stream", whole.into())]), &cache(), &BillingStore::default());
        assert_eq!((out.status, &out.body["choices"][0]["message"]["content"]), (200, &json!("a")));
    }

    #[test]
    fn a_200_without_an_answer_is_an_error() {
        for reply in ["{\"error\":{\"message\":\"x\"}}", "{}", "{\"choices\":[]}"] {
            let providers = serve(vec![("application/json", reply.into()); 2]);
            assert_eq!(call(&providers, &cache(), &BillingStore::default()).status, 502, "{reply}");
            let billing = BillingStore::default();
            let plain = chat_completions("t1", &body(), None, &HashMap::new(), &providers, &billing, None, None, None, None);
            assert_eq!(plain.status, 502, "{reply}");
        }
    }

    /// The caller hung up: stop the provider too, do not blame it, and count what it produced.
    #[test]
    fn a_caller_that_is_gone_ends_the_provider_call() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", l.local_addr().unwrap());
        let (tx, dropped) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            read_request(&mut s);
            let _ = write!(s, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n");
            let began = Instant::now();
            while began.elapsed() < Duration::from_secs(5) {
                if s.write_all(b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x \"}}]}\n\n").is_err() {
                    let _ = tx.send(());
                    return;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let (b, b_called) = parts("b", vec!["other"], false);
        let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(OpenAiCompatProvider::new("p", &url, None, None)), b];
        let (cache, billing) = (cache(), BillingStore::default());
        let circuit = CircuitBreaker::new(1, 60_000, Arc::new(|| 0));
        let seen = std::cell::Cell::new(0);
        let out = chat_completions_stream(
            "t1", &body(), None, &HashMap::new(), &providers, &billing, None, Some(&circuit), Some(&cache), None,
            &mut |_: &str| seen.set(seen.get() + 1), &|| seen.get() >= 3,
        );
        assert_eq!((out.status, &out.body["error"]), (499, &json!("caller_gone")));
        dropped.recv_timeout(Duration::from_secs(3)).expect("connection to the provider must close");
        assert!(circuit.allow("p"));
        assert!(!b_called.load(Ordering::SeqCst));
        assert_eq!(billing.usage("t1")["entries"][0]["completion_tokens"], 3);
    }
}
