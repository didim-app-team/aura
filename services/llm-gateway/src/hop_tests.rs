//! Mock Nopsy hop: VirtualKey, cache hit skips Nopsy, 4xx does not fall back, PII restore, Pod URL stays on Nopsy.

use crate::hop::{NopsyHopProvider, NopsyKeyBook};
use crate::providers::OpenAiCompatProvider;
use crate::{
    chat_completions, chat_completions_stream, embeddings, BillingStore, ChatProvider, EmbeddingProvider, FnProvider,
    LlmRateLimiter, ProviderOutcome, ProviderResponse, ResponseCache, TenantBudgetBook,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

fn tiers() -> HashMap<String, String> {
    HashMap::new()
}

struct Seen {
    calls: AtomicU32,
    auth: Mutex<Vec<String>>,
    cache_control: Mutex<Vec<String>>,
    bodies: Mutex<Vec<String>>,
}

fn mock_nopsy(status: u16, reply: impl Fn(&str) -> String + Send + 'static) -> (String, Arc<Seen>) {
    mock_nopsy_models(200, status, reply)
}

fn mock_nopsy_models(
    models_status: u16,
    status: u16,
    reply: impl Fn(&str) -> String + Send + 'static,
) -> (String, Arc<Seen>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/v1", listener.local_addr().unwrap());
    let seen = Arc::new(Seen {
        calls: AtomicU32::new(0),
        auth: Mutex::new(Vec::new()),
        cache_control: Mutex::new(Vec::new()),
        bodies: Mutex::new(Vec::new()),
    });
    let seen2 = seen.clone();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let mut conn = conn.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 8192];
            loop {
                let n = conn.read(&mut buf).unwrap();
                req.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&req);
                let Some(head) = text.find("\r\n\r\n") else {
                    continue;
                };
                let len: usize = text
                    .to_lowercase()
                    .split("content-length: ")
                    .nth(1)
                    .and_then(|r| r.split("\r\n").next())
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                if n == 0 || req.len() >= head + 4 + len {
                    break;
                }
            }
            let text = String::from_utf8_lossy(&req).to_string();
            let lower = text.to_lowercase();
            let is_models = lower.starts_with("get ") && lower.contains("/models");
            if !is_models {
                seen2.calls.fetch_add(1, Ordering::SeqCst);
            }
            let auth = lower
                .lines()
                .find(|l| l.starts_with("authorization:"))
                .unwrap_or("")
                .to_string();
            let cc = lower
                .lines()
                .find(|l| l.starts_with("cache-control:"))
                .unwrap_or("")
                .to_string();
            seen2.auth.lock().unwrap().push(auth.clone());
            seen2.cache_control.lock().unwrap().push(cc);
            let body = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
            if !is_models {
                seen2.bodies.lock().unwrap().push(body.clone());
            }
            if !auth.contains("bearer nopsy_vk_") {
                let _ = write!(
                    conn,
                    "HTTP/1.1 401 X\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{{}}"
                );
                continue;
            }
            let (code, payload) = if is_models {
                (models_status, reply(""))
            } else {
                (status, reply(&body))
            };
            let _ = write!(
                conn,
                "HTTP/1.1 {code} X\r\ncontent-type: application/json\r\nx-nopsy-request-id: req-1\r\nx-nopsy-resolved-model: exaone\r\nx-nopsy-backend-pool: agg\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                payload.len()
            );
        }
    });
    (url, seen)
}

fn hop(url: &str, keys: Arc<NopsyKeyBook>) -> NopsyHopProvider {
    let mut inner = OpenAiCompatProvider::new("nopsy", url, None, None);
    inner.extra_headers = vec![("cache-control".into(), "no-store".into())];
    NopsyHopProvider { inner, keys }
}

fn chat_ok(content: &str) -> String {
    json!({
        "id": "n1",
        "model": "exaone",
        "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1}
    })
    .to_string()
}

#[test]
fn missing_tenant_key_is_403_and_does_not_call_nopsy() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("ok"));
    let keys = NopsyKeyBook::from_map(HashMap::new());
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(hop(&url, keys))];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t-missing",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 403);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn hop_sends_virtual_key_and_no_store() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    assert_eq!(out.body["choices"][0]["message"]["content"], "from-nopsy");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    assert!(seen.auth.lock().unwrap()[0].contains("nopsy_vk_test_s3cret"));
    assert!(seen.cache_control.lock().unwrap()[0].contains("no-store"));
    assert_eq!(out.body["aura"]["nopsy"]["request_id"], "req-1");
    assert_eq!(out.body["aura"]["nopsy"]["resolved_model"], "exaone");
    assert_eq!(out.body["aura"]["nopsy"]["backend_pool"], "agg");
    let sent: Value = serde_json::from_str(&seen.bodies.lock().unwrap()[0]).unwrap();
    assert_eq!(sent["model"], "exaone");
}

#[test]
fn stream_hop_sends_virtual_key_and_no_store() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy-stream"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","stream":true,"messages":[{"role":"user","content":"hi"}]});
    let mut deltas = Vec::new();
    let out = chat_completions_stream(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
        &mut |d| deltas.push(d.to_string()),
        &|| false,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    assert_eq!(deltas.concat(), "from-nopsy-stream");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    assert!(seen.auth.lock().unwrap()[0].contains("nopsy_vk_test_s3cret"));
    assert!(seen.cache_control.lock().unwrap()[0].contains("no-store"));
    let sent: Value = serde_json::from_str(&seen.bodies.lock().unwrap()[0]).unwrap();
    assert_eq!(sent["model"], "exaone");
    assert_eq!(sent["stream"], true);
}

#[test]
fn aura_auto_hop_sends_resolved_actual_model() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let mut tiers = HashMap::new();
    tiers.insert("simple".into(), "exaone".into());
    tiers.insert("medium".into(), "exaone".into());
    tiers.insert("complex".into(), "exaone".into());
    let body = json!({"model":"aura-auto","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1", &body, None, &tiers, &providers, &billing, None, None, None, None,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    let sent: Value = serde_json::from_str(&seen.bodies.lock().unwrap()[0]).unwrap();
    assert_eq!(sent["model"], "exaone");
    assert_ne!(sent["model"], "aura-auto");
}

#[test]
fn hop_ignores_provider_model_pin() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let item = json!({
        "name": "nopsy",
        "kind": "nopsy",
        "baseUrl": url,
        "model": "pinned-model"
    });
    let hop = NopsyHopProvider::from_config(&item, NopsyKeyBook::from_map(map)).unwrap();
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(hop)];
    let billing = BillingStore::default();
    let mut tiers = HashMap::new();
    tiers.insert("simple".into(), "exaone".into());
    tiers.insert("medium".into(), "exaone".into());
    tiers.insert("complex".into(), "exaone".into());
    let body = json!({"model":"aura-auto","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1", &body, None, &tiers, &providers, &billing, None, None, None, None,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    let sent: Value = serde_json::from_str(&seen.bodies.lock().unwrap()[0]).unwrap();
    assert_eq!(sent["model"], "exaone");
    assert_ne!(sent["model"], "pinned-model");
}

#[test]
fn cache_hit_does_not_call_nopsy() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("cached"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let cache = ResponseCache::with_default_ttl(Arc::new(|| 1_000_000));
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let a = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
    );
    let b = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
    );
    assert_eq!(a.status, 200);
    assert_eq!(b.status, 200);
    assert_eq!(b.body["aura"]["cache"]["hit"], true);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn stream_cache_hit_does_not_call_nopsy() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("cached-stream"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let cache = ResponseCache::with_default_ttl(Arc::new(|| 1_000_000));
    let body = json!({"model":"exaone","stream":true,"messages":[{"role":"user","content":"hi"}]});
    let mut first = Vec::new();
    let a = chat_completions_stream(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
        &mut |d| first.push(d.to_string()),
        &|| false,
    );
    let mut second = Vec::new();
    let b = chat_completions_stream(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
        &mut |d| second.push(d.to_string()),
        &|| false,
    );
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(b.status, 200, "{}", b.body);
    assert_eq!(b.body["aura"]["cache"]["hit"], true);
    assert!(second.is_empty(), "cache hit must not emit stream deltas {second:?}");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn nopsy_408_429_falls_back_to_openai() {
    for status in [408u16, 429, 503] {
        let (url, seen) = mock_nopsy(status, |_| "{}".into());
        let mut map = HashMap::new();
        map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
        let openai_calls = Arc::new(AtomicU32::new(0));
        let c = openai_calls.clone();
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(hop(&url, NopsyKeyBook::from_map(map))),
            Box::new(FnProvider {
                id: "openai".into(),
                f: Box::new(move |model, _, _| {
                    c.fetch_add(1, Ordering::SeqCst);
                    ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
                }),
            }),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
        let out = chat_completions(
            "t1",
            &body,
            None,
            &tiers(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
        );
        assert_eq!(out.status, 200, "status {status} body {}", out.body);
        assert_eq!(out.body["choices"][0]["message"]["content"], "openai");
        assert_eq!(
            openai_calls.load(Ordering::SeqCst),
            1,
            "openai must run after nopsy {status}"
        );
        assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn nopsy_4xx_does_not_fall_back_to_openai() {
    for status in [400u16, 401, 403] {
        let (url, seen) = mock_nopsy(status, |_| "{}".into());
        let mut map = HashMap::new();
        map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
        let openai_calls = Arc::new(AtomicU32::new(0));
        let c = openai_calls.clone();
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(hop(&url, NopsyKeyBook::from_map(map))),
            Box::new(FnProvider {
                id: "openai".into(),
                f: Box::new(move |model, _, _| {
                    c.fetch_add(1, Ordering::SeqCst);
                    ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
                }),
            }),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
        let out = chat_completions(
            "t1",
            &body,
            None,
            &tiers(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
        );
        assert_eq!(out.status, status, "status {status} body {}", out.body);
        assert_eq!(
            openai_calls.load(Ordering::SeqCst),
            0,
            "openai must not run after nopsy {status}"
        );
        assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn stream_nopsy_4xx_does_not_fall_back_to_openai() {
    for status in [400u16, 401, 403] {
        let (url, seen) = mock_nopsy(status, |_| "{}".into());
        let mut map = HashMap::new();
        map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
        let openai_calls = Arc::new(AtomicU32::new(0));
        let c = openai_calls.clone();
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(hop(&url, NopsyKeyBook::from_map(map))),
            Box::new(FnProvider {
                id: "openai".into(),
                f: Box::new(move |model, _, _| {
                    c.fetch_add(1, Ordering::SeqCst);
                    ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
                }),
            }),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"exaone","stream":true,"messages":[{"role":"user","content":"hi"}]});
        let mut deltas = Vec::new();
        let out = chat_completions_stream(
            "t1",
            &body,
            None,
            &tiers(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
            &mut |d| deltas.push(d.to_string()),
            &|| false,
        );
        assert_eq!(out.status, status, "status {status} body {}", out.body);
        assert!(deltas.is_empty(), "stream 4xx must not emit {deltas:?}");
        assert_eq!(
            openai_calls.load(Ordering::SeqCst),
            0,
            "openai must not run after nopsy stream {status}"
        );
        assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn stream_nopsy_models_401_403_does_not_fall_back_to_openai() {
    for status in [401u16, 403] {
        let (url, seen) = mock_nopsy_models(status, 200, |_| chat_ok("ok"));
        let mut map = HashMap::new();
        map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
        let openai_calls = Arc::new(AtomicU32::new(0));
        let c = openai_calls.clone();
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(hop(&url, NopsyKeyBook::from_map(map))),
            Box::new(FnProvider {
                id: "openai".into(),
                f: Box::new(move |model, _, _| {
                    c.fetch_add(1, Ordering::SeqCst);
                    ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
                }),
            }),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"exaone","stream":true,"messages":[{"role":"user","content":"hi"}]});
        let mut deltas = Vec::new();
        let out = chat_completions_stream(
            "t1",
            &body,
            None,
            &tiers(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
            &mut |d| deltas.push(d.to_string()),
            &|| false,
        );
        assert_eq!(out.status, status, "status {status} body {}", out.body);
        assert!(deltas.is_empty(), "stream models {status} must not emit {deltas:?}");
        assert_eq!(openai_calls.load(Ordering::SeqCst), 0);
        assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
    }
}

#[test]
fn stream_nopsy_408_429_falls_back_to_openai() {
    for status in [408u16, 429, 503] {
        let (url, seen) = mock_nopsy(status, |_| "{}".into());
        let mut map = HashMap::new();
        map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
        let openai_calls = Arc::new(AtomicU32::new(0));
        let c = openai_calls.clone();
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(hop(&url, NopsyKeyBook::from_map(map))),
            Box::new(FnProvider {
                id: "openai".into(),
                f: Box::new(move |model, _, _| {
                    c.fetch_add(1, Ordering::SeqCst);
                    ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
                }),
            }),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"exaone","stream":true,"messages":[{"role":"user","content":"hi"}]});
        let mut deltas = Vec::new();
        let out = chat_completions_stream(
            "t1",
            &body,
            None,
            &tiers(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
            &mut |d| deltas.push(d.to_string()),
            &|| false,
        );
        assert_eq!(out.status, 200, "status {status} body {}", out.body);
        assert_eq!(deltas.concat(), "openai");
        assert_eq!(
            openai_calls.load(Ordering::SeqCst),
            1,
            "openai must run after nopsy stream {status}"
        );
        assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    }
}

#[test]
fn pii_request_is_not_cached() {
    let (url, seen) = mock_nopsy(200, |body| {
        let v: Value = serde_json::from_str(body).unwrap_or(json!({}));
        let content = v["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        chat_ok(&content)
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let cache = ResponseCache::with_default_ttl(Arc::new(|| 1_000_000));
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"메일 a@b.com"}]});
    let a = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
    );
    let b = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
    );
    assert_eq!(a.status, 200, "{}", a.body);
    assert_eq!(b.status, 200, "{}", b.body);
    assert_eq!(b.body["aura"]["cache"]["hit"], false);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn aura_restores_pii_in_function_response() {
    let (url, seen) = mock_nopsy(200, |body| {
        let v: Value = serde_json::from_str(body).unwrap_or(json!({}));
        let content = v["messages"][0]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        chat_ok(&content)
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"메일 a@b.com"}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    let sent = seen.bodies.lock().unwrap()[0].clone();
    assert!(
        !sent.contains("a@b.com"),
        "nopsy must see vault token, got {sent}"
    );
    assert!(sent.contains("[[PII:EMAIL:"));
    assert_eq!(out.body["choices"][0]["message"]["content"], "메일 a@b.com");
}

#[test]
fn embeddings_sends_vaulted_input() {
    let (url, seen) = mock_nopsy(200, |_| {
        json!({"data":[{"index":0,"embedding":[0.1]}],"usage":{"prompt_tokens":1}}).to_string()
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"bge","input":"메일 a@b.com"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    let sent = seen.bodies.lock().unwrap()[0].clone();
    assert!(
        !sent.contains("a@b.com"),
        "nopsy embeddings must see vault token, got {sent}"
    );
    assert!(sent.contains("[[PII:EMAIL:"));
    assert!(seen.auth.lock().unwrap()[0].contains("nopsy_vk_test_s3cret"));
    assert!(seen.cache_control.lock().unwrap()[0].contains("no-store"));
}

#[test]
fn embeddings_nopsy_400_is_returned() {
    let (url, seen) = mock_nopsy(400, |_| "{}".into());
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"bge","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 400, "{}", out.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn embeddings_nopsy_401_is_returned() {
    let (url, seen) = mock_nopsy(401, |_| "{}".into());
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"bge","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 401);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn embeddings_nopsy_403_is_returned() {
    let (url, seen) = mock_nopsy(403, |_| "{}".into());
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"bge","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 403, "{}", out.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn embeddings_nopsy_models_401_is_returned() {
    let (url, seen) = mock_nopsy_models(401, 200, |_| {
        json!({"data":[{"index":0,"embedding":[0.1]}],"usage":{"prompt_tokens":1}}).to_string()
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"bge","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 401, "{}", out.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn embeddings_nopsy_models_403_is_returned() {
    let (url, seen) = mock_nopsy_models(403, 200, |_| {
        json!({"data":[{"index":0,"embedding":[0.1]}],"usage":{"prompt_tokens":1}}).to_string()
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"bge","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 403, "{}", out.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn hop_nopsy_models_401_is_returned() {
    let (url, seen) = mock_nopsy_models(401, 200, |_| chat_ok("ok"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let openai_calls = Arc::new(AtomicU32::new(0));
    let c = openai_calls.clone();
    let providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(hop(&url, NopsyKeyBook::from_map(map))),
        Box::new(FnProvider {
            id: "openai".into(),
            f: Box::new(move |model, _, _| {
                c.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
            }),
        }),
    ];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 401, "{}", out.body);
    assert_eq!(openai_calls.load(Ordering::SeqCst), 0);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn hop_nopsy_models_403_is_returned() {
    let (url, seen) = mock_nopsy_models(403, 200, |_| chat_ok("ok"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let openai_calls = Arc::new(AtomicU32::new(0));
    let c = openai_calls.clone();
    let providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(hop(&url, NopsyKeyBook::from_map(map))),
        Box::new(FnProvider {
            id: "openai".into(),
            f: Box::new(move |model, _, _| {
                c.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
            }),
        }),
    ];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 403, "{}", out.body);
    assert_eq!(openai_calls.load(Ordering::SeqCst), 0);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn embeddings_missing_key_is_403() {
    let (url, seen) = mock_nopsy(200, |_| {
        json!({"data":[{"index":0,"embedding":[0.1]}],"usage":{"prompt_tokens":1}}).to_string()
    });
    let hop = hop(&url, NopsyKeyBook::from_map(HashMap::new()));
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "bge".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t-missing",
        &json!({"model":"bge","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 403);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn nopsy_models_requires_virtual_key() {
    let (url, _seen) = mock_nopsy(200, |_| json!({"data":[{"id":"exaone"}]}).to_string());
    let err = crate::hop::nopsy_models(&url, "").unwrap_err();
    assert_eq!(err.0, 401);
    let ok = crate::hop::nopsy_models(&url, "nopsy_vk_test_s3cret").unwrap();
    assert_eq!(ok["data"][0]["id"], "exaone");
}

#[test]
fn nopsy_models_hides_virtual_models() {
    let (url, _) = mock_nopsy(200, |_| {
        json!({
            "data":[
                {"id":"exaone"},
                {"id":"nopsy-auto","x_nopsy_virtual": true}
            ]
        })
        .to_string()
    });
    let ok = crate::hop::nopsy_models(&url, "nopsy_vk_test_s3cret").unwrap();
    let ids: Vec<&str> = ok["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["exaone"]);
}

#[test]
fn hop_rejects_nopsy_virtual_model_name() {
    let (url, seen) = mock_nopsy(200, |_| {
        json!({
            "data":[
                {"id":"exaone"},
                {"id":"nopsy-auto","x_nopsy_virtual": true}
            ]
        })
        .to_string()
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let body = json!({"model":"nopsy-auto","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 400, "{}", out.body);
    assert_eq!(out.body["error"], "nopsy_virtual_model");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn stream_hop_rejects_nopsy_virtual_model_name() {
    let (url, seen) = mock_nopsy(200, |_| {
        json!({
            "data":[
                {"id":"exaone"},
                {"id":"nopsy-auto","x_nopsy_virtual": true}
            ]
        })
        .to_string()
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let openai_calls = Arc::new(AtomicU32::new(0));
    let c = openai_calls.clone();
    let providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(hop(&url, NopsyKeyBook::from_map(map))),
        Box::new(FnProvider {
            id: "openai".into(),
            f: Box::new(move |model, _, _| {
                c.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Ok(ProviderResponse::text("o", model, "openai", "openai"))
            }),
        }),
    ];
    let billing = BillingStore::default();
    let body = json!({"model":"nopsy-auto","stream":true,"messages":[{"role":"user","content":"hi"}]});
    let mut deltas = Vec::new();
    let out = chat_completions_stream(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
        &mut |d| deltas.push(d.to_string()),
        &|| false,
    );
    assert_eq!(out.status, 400, "{}", out.body);
    assert_eq!(out.body["error"], "nopsy_virtual_model");
    assert!(deltas.is_empty(), "virtual stream must not emit {deltas:?}");
    assert_eq!(openai_calls.load(Ordering::SeqCst), 0);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

#[test]
fn embeddings_hop_rejects_nopsy_virtual_model_name() {
    let (url, seen) = mock_nopsy(200, |_| {
        json!({
            "data":[
                {"id":"bge"},
                {"id":"nopsy-embed","x_nopsy_virtual": true}
            ]
        })
        .to_string()
    });
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let provider = EmbeddingProvider {
        name: "nopsy".into(),
        model: "nopsy-embed".into(),
        usd_per_million_tokens: 0.0,
        backend: Box::new(hop(&url, NopsyKeyBook::from_map(map))),
    };
    let billing = BillingStore::default();
    let now = Arc::new(|| 1_000u64);
    let rate = LlmRateLimiter::new(20.0, 40.0, now.clone());
    let budget = TenantBudgetBook::new(None, now.clone());
    let out = embeddings(
        "t1",
        &json!({"model":"nopsy-embed","input":"hi"}),
        Some(&provider),
        &billing,
        &rate,
        &budget,
    );
    assert_eq!(out.status, 400, "{}", out.body);
    assert_eq!(out.body["error"], "nopsy_virtual_model");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}

fn temp_keys_dir(tag: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "aura-nopsy-keys-{}-{}-{}",
        tag,
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn key_file_hot_reload() {
    let dir = temp_keys_dir("reload");
    let path = dir.join("keys.json");
    std::fs::write(&path, r#"{"t1":"nopsy_vk_old_s3cret"}"#).unwrap();
    let book = NopsyKeyBook::from_path(Some(path.to_str().unwrap().into()));
    assert_eq!(book.token("t1").as_deref(), Some("nopsy_vk_old_s3cret"));
    std::fs::write(&path, r#"{"t1":"nopsy_vk_new_s3cret"}"#).unwrap();
    assert_eq!(book.token("t1").as_deref(), Some("nopsy_vk_new_s3cret"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn key_file_missing_or_invalid_clears_map() {
    let dir = temp_keys_dir("clear");
    let path = dir.join("keys.json");
    std::fs::write(&path, r#"{"t1":"nopsy_vk_old_s3cret"}"#).unwrap();
    let book = NopsyKeyBook::from_path(Some(path.to_str().unwrap().into()));
    assert_eq!(book.token("t1").as_deref(), Some("nopsy_vk_old_s3cret"));
    std::fs::remove_file(&path).unwrap();
    assert_eq!(book.token("t1"), None);
    std::fs::write(&path, r#"{"t1":"nopsy_vk_new_s3cret"}"#).unwrap();
    assert_eq!(book.token("t1").as_deref(), Some("nopsy_vk_new_s3cret"));
    std::fs::write(&path, "not-json").unwrap();
    assert_eq!(book.token("t1"), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn deleted_key_file_is_403_and_does_not_call_nopsy() {
    let dir = temp_keys_dir("gone");
    let path = dir.join("keys.json");
    std::fs::write(&path, r#"{"t1":"nopsy_vk_test_s3cret"}"#).unwrap();
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy"));
    let keys = NopsyKeyBook::from_path(Some(path.to_str().unwrap().into()));
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(hop(&url, keys))];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let first = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(first.status, 200, "{}", first.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    std::fs::remove_file(&path).unwrap();
    let second = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(second.status, 403, "{}", second.body);
    assert_eq!(second.body["error"], "nopsy_key_missing");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn aura_only_secret_is_blocked() {
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(crate::StubProvider::ok("stub", "nope"))];
    let billing = BillingStore::default();
    let body = json!({"model":"m","messages":[{"role":"user","content":"AKIAABCDEFGHIJKLMNOP"}]});
    let out = chat_completions(
        "t",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 400);
    assert_eq!(out.body["error"], "guardrail_blocked");
}

#[test]
fn nopsy_rejects_chat_without_virtual_key() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("ok"));
    let mut inner = OpenAiCompatProvider::new("nopsy", &url, None, None);
    inner.extra_headers = vec![("cache-control".into(), "no-store".into())];
    let messages = vec![json!({"role":"user","content":"hi"})];
    match inner.complete("exaone", &messages, &json!({})) {
        ProviderOutcome::Err { code, message } => {
            assert_eq!(code, crate::PROVIDER_REJECTED);
            assert!(message.starts_with("401:"), "{message}");
        }
        ProviderOutcome::Ok(_) => panic!("nopsy must reject a missing VirtualKey"),
    }
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn aura_hop_selects_nopsy_service_url_not_a_pod() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let hop = hop(&url, NopsyKeyBook::from_map(map));
    assert_eq!(hop.base_url(), Some(url.as_str()));
    let router = crate::nopsy_pipe::AuraEndpointRouter {
        id: hop.id().into(),
        base_url: hop.base_url().unwrap().into(),
    };
    let req = crate::canonical_chat("r", "t1", "exaone", &json!({"messages":[]}), false);
    let picked = nopsy_common::EndpointRouter::pick(
        &router,
        &nopsy_common::ModelSpec {
            name: "exaone".into(),
            task: nopsy_common::Task::Chat,
            modalities: vec![nopsy_common::Modality::Text],
            model_impl: None,
            max_model_len: 0,
            sub_block_size: None,
            mm_limits: None,
            pool_endpoint: None,
        },
        &req,
    )
    .unwrap();
    assert_eq!(picked.endpoint.base_url, url);
    assert_eq!(picked.endpoint.pool, "aura");
    assert!(picked.endpoint.base_url.contains("127.0.0.1"));
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(hop)];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":"hi"}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 200, "{}", out.body);
    assert_eq!(seen.calls.load(Ordering::SeqCst), 1);
    assert_eq!(out.body["aura"]["nopsy"]["backend_pool"], "agg");
}

#[test]
fn hop_only_remote_image_url_is_403_without_calling_nopsy() {
    let (url, seen) = mock_nopsy(200, |_| chat_ok("from-nopsy"));
    let mut map = HashMap::new();
    map.insert("t1".into(), "nopsy_vk_test_s3cret".into());
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(hop(&url, NopsyKeyBook::from_map(map)))];
    let billing = BillingStore::default();
    let body = json!({"model":"exaone","messages":[{"role":"user","content":[
        {"type":"text","text":"see"},
        {"type":"image_url","image_url":{"url":"https://example.com/a.png"}}
    ]}]});
    let out = chat_completions(
        "t1",
        &body,
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 403);
    assert_eq!(out.body["error"], "image_host_not_allowed");
    assert_eq!(seen.calls.load(Ordering::SeqCst), 0);
}
