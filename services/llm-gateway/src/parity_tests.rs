//! Node `gateway.selftest.js` parity — cluster-free (Phase 2B TDD).

use crate::*;
use serde_json::json;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

fn tiers() -> HashMap<String, String> {
    let mut m = HashMap::new();
    m.insert("simple".into(), "model-cheap".into());
    m.insert("medium".into(), "model-mid".into());
    m.insert("complex".into(), "model-strong".into());
    m
}

#[test]
fn clients_remain_node_python() {
    let clients = Path::new(env!("CARGO_MANIFEST_DIR")).join("clients");
    assert!(clients.join("client.js").is_file(), "clients/client.js must stay");
    assert!(clients.join("client.py").is_file(), "clients/client.py must stay");
    let js = std::fs::read_to_string(clients.join("client.js")).unwrap();
    assert!(js.contains("provider_direct_forbidden") || js.contains("assertFunctionLlmEgress"));
}

#[test]
fn router_heuristic_units() {
    let simple = score_prompt(&[json!({"role":"user","content":"hi"})]);
    assert_eq!(simple.tier, "simple");

    let complex = score_prompt(&[json!({
        "role":"user",
        "content":"Please analyze step-by-step and refactor this function carefully: ```js\nfunction x(){}\n```"
    })]);
    assert_eq!(complex.tier, "complex");

    let r = resolve_route(
        AUTO_MODEL,
        &[json!({"role":"user","content":"hi"})],
        None,
        Some(&tiers()),
    );
    assert!(r.routed);
    assert_eq!(r.model, "model-cheap");
    assert_eq!(r.route.as_ref().unwrap().tier, "simple");

    let pinned = resolve_route(
        AUTO_MODEL,
        &[json!({"role":"user","content":"hi"})],
        Some("complex"),
        Some(&tiers()),
    );
    assert_eq!(pinned.model, "model-strong");
    assert_eq!(pinned.route.as_ref().unwrap().tier, "complex");

    let empty = HashMap::new();
    let err = resolve_route(
        AUTO_MODEL,
        &[json!({"role":"user","content":"hi"})],
        None,
        Some(&empty),
    );
    assert_eq!(err.error.as_deref(), Some("routing_tiers_empty"));
}

#[test]
fn validation_and_defaults() {
    let billing = BillingStore::default();
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(StubProvider::ok("stub", "ok"))];
    let missing = chat_completions(
        "",
        &json!({"model":"m","messages":[{"role":"user","content":"x"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(missing.status, 400);
    assert_eq!(missing.body["error"], "tenant_id_required");

    let bad = chat_completions(
        "t1",
        &json!({"model":"m","messages":"nope"}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(bad.status, 400);
    assert_eq!(bad.body["error"], "messages_required");

    assert!(DEFAULT_RATE_PER_SEC.is_finite() && DEFAULT_RATE_PER_SEC > f64::EPSILON);
    assert!(DEFAULT_BURST.is_finite() && DEFAULT_BURST >= 1.0);
}

#[test]
fn chat_happy_path_and_billing() {
    let billing = BillingStore::default();
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(StubProvider::ok("stub", "hello-from-stub"))];
    let out = chat_completions(
        "t1",
        &json!({
            "model":"aura-default",
            "messages":[{"role":"user","content":"ping"}]
        }),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 200);
    assert_eq!(out.body["object"], "chat.completion");
    assert!(out.body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap()
        .contains("hello-from-stub"));
    let u = billing.usage("t1");
    assert!(u["prompt_tokens"].as_u64().unwrap() >= 1);
    assert!(u["cost_usd"].as_f64().unwrap() > 0.0);
    assert_eq!(u["entries"].as_array().unwrap().len(), 1);
}

#[test]
fn fallback_on_primary_failure() {
    let billing = BillingStore::default();
    let primary_calls = Arc::new(AtomicU32::new(0));
    let fallback_calls = Arc::new(AtomicU32::new(0));
    let p_calls = Arc::clone(&primary_calls);
    let f_calls = Arc::clone(&fallback_calls);

    let providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(FnProvider {
            id: "primary".into(),
            f: Box::new(move |_m, _msgs, _extras| {
                p_calls.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Err {
                    code: "provider_error".into(),
                    message: "primary_down".into(),
                }
            }),
        }),
        Box::new(FnProvider {
            id: "fallback".into(),
            f: Box::new(move |model, _msgs, _extras| {
                f_calls.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Ok(ProviderResponse {
                    id: "chatcmpl-fb".into(),
                    model: if model.is_empty() {
                        "aura-fallback".into()
                    } else {
                        model.to_string()
                    },
                    content: "from-fallback".into(),
                    prompt_tokens: 2,
                    completion_tokens: 3,
                    provider: "fallback".into(),
                    tool_calls: None,
                    finish_reason: "stop".into(),
                })
            }),
        }),
    ];

    let res = chat_completions(
        "t-fb",
        &json!({
            "model":"aura-default",
            "messages":[{"role":"user","content":"hi"}]
        }),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(res.status, 200);
    assert_eq!(primary_calls.load(Ordering::SeqCst), 1);
    assert_eq!(fallback_calls.load(Ordering::SeqCst), 1);
    assert!(res.body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap()
        .contains("from-fallback"));
    assert_eq!(res.body["aura"]["fallback_used"], true);
    assert_eq!(res.body["aura"]["provider"], "fallback");
    assert!(res.body["aura"]["attempts"].as_array().unwrap().len() >= 2);
    let entry = &billing.usage("t-fb")["entries"][0];
    assert_eq!(entry["fallback_used"], true);
    assert_eq!(entry["provider"], "fallback");
}

#[test]
fn aura_auto_routes_and_records_tier() {
    let billing = BillingStore::default();
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(StubProvider::ok("p", "routed"))];
    let hi = chat_completions(
        "t-auto",
        &json!({
            "model":"aura-auto",
            "messages":[{"role":"user","content":"hi"}]
        }),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(hi.status, 200);
    assert_eq!(hi.body["model"], "model-cheap");
    assert_eq!(hi.body["aura"]["model_requested"], "aura-auto");
    assert_eq!(hi.body["aura"]["route"]["tier"], "simple");
    assert_eq!(billing.usage("t-auto")["entries"][0]["route_tier"], "simple");
}

#[test]
fn tenant_rate_limit_429() {
    let billing = BillingStore::default();
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(StubProvider::ok("p", "x"))];
    let rl = LlmRateLimiter::new(1.0, 1.0, Arc::new(|| 1_000_000u64));

    let a = chat_completions(
        "noisy",
        &json!({"model":"m","messages":[{"role":"user","content":"a"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        Some(&rl),
        None,
        None,
        None,
    );
    assert_eq!(a.status, 200);

    let b = chat_completions(
        "noisy",
        &json!({"model":"m","messages":[{"role":"user","content":"b"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        Some(&rl),
        None,
        None,
        None,
    );
    assert_eq!(b.status, 429);
    assert_eq!(b.body["error"], "rate_limited");

    let other = chat_completions(
        "quiet",
        &json!({"model":"m","messages":[{"role":"user","content":"c"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        Some(&rl),
        None,
        None,
        None,
    );
    assert_eq!(other.status, 200);
}

#[test]
fn all_providers_fail_returns_502() {
    let billing = BillingStore::default();
    let providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(StubProvider::fail("a")),
        Box::new(StubProvider::fail("b")),
    ];
    let out = chat_completions(
        "t",
        &json!({"model":"m","messages":[{"role":"user","content":"x"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(out.status, 502);
    assert_eq!(out.body["error"], "all_providers_failed");
    assert!(out.body["aura"]["attempts"].as_array().unwrap().len() >= 2);
}

#[test]
fn circuit_breaker_opens_after_failures() {
    let billing = BillingStore::default();
    let fail_count = Arc::new(AtomicU32::new(0));
    let fc = Arc::clone(&fail_count);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(FnProvider {
        id: "flaky".into(),
        f: Box::new(move |_m, _msgs, _extras| {
            fc.fetch_add(1, Ordering::SeqCst);
            ProviderOutcome::Err {
                code: "provider_error".into(),
                message: "upstream_down".into(),
            }
        }),
    })];
    let cb = CircuitBreaker::new(2, 60_000, Arc::new(|| 1_000_000u64));

    let r1 = chat_completions(
        "cb",
        &json!({"model":"m","messages":[{"role":"user","content":"1"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        Some(&cb),
        None,
        None,
    );
    assert_eq!(r1.status, 502);

    let r2 = chat_completions(
        "cb",
        &json!({"model":"m","messages":[{"role":"user","content":"2"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        Some(&cb),
        None,
        None,
    );
    assert_eq!(r2.status, 502);

    let r3 = chat_completions(
        "cb",
        &json!({"model":"m","messages":[{"role":"user","content":"3"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        Some(&cb),
        None,
        None,
    );
    assert_eq!(r3.status, 503);
    assert_eq!(r3.body["error"], "circuit_open");
    assert_eq!(
        fail_count.load(Ordering::SeqCst),
        2,
        "open circuit must not call provider"
    );
}

/// Local HTTP provider that answers every call with `status`; returns its base URL and call count.
fn http_provider(status: u16) -> (String, Arc<AtomicU32>) {
    http_json_provider(status, "{}")
}

/// Local HTTP provider that answers every call with `status` and a JSON body.
fn http_json_provider(status: u16, payload: &str) -> (String, Arc<AtomicU32>) {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let calls = Arc::new(AtomicU32::new(0));
    let seen = Arc::clone(&calls);
    let payload = payload.to_string();
    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let mut conn = conn.unwrap();
            seen.fetch_add(1, Ordering::SeqCst);
            let mut req = Vec::new();
            let mut buf = [0u8; 4096];
            // Headers, then content-length bytes of body.
            loop {
                let n = conn.read(&mut buf).unwrap();
                req.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&req).to_lowercase();
                let Some(head) = text.find("\r\n\r\n") else {
                    assert!(n > 0, "request ended early");
                    continue;
                };
                let len: usize = text
                    .split("content-length: ")
                    .nth(1)
                    .and_then(|r| r.split("\r\n").next())
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                if n == 0 || req.len() >= head + 4 + len {
                    break;
                }
            }
            let _ = write!(
                conn,
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                payload.len()
            );
        }
    });
    (url, calls)
}

fn chat_ok_json(content: &str) -> String {
    json!({
        "id": "c1",
        "model": "m",
        "choices": [{"message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1}
    })
    .to_string()
}

/// Calls a provider answering `status` three times with threshold 2; returns (last status, calls made).
fn three_calls(status: u16, stream: bool) -> (u16, u32) {
    let (url, calls) = http_provider(status);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(OpenAiCompatProvider::new("p", url, None, None))];
    let billing = BillingStore::default();
    let cb = CircuitBreaker::new(2, 60_000, Arc::new(|| 1_000_000u64));
    let body = json!({"model":"m","messages":[{"role":"user","content":"x"}]});
    let mut last = 0;
    for _ in 0..3 {
        let out = if stream {
            chat_completions_stream(
                "t", &body, None, &tiers(), &providers, &billing, None, Some(&cb), None, None, &mut |_| {}, &|| false,
            )
        } else {
            chat_completions("t", &body, None, &tiers(), &providers, &billing, None, Some(&cb), None, None)
        };
        last = out.status;
    }
    (last, calls.load(Ordering::SeqCst))
}

#[test]
fn provider_faults_open_circuit() {
    for status in [408, 429, 500, 503] {
        assert_eq!(three_calls(status, false), (503, 2), "status {status}");
        assert_eq!(three_calls(status, true), (503, 2), "stream, status {status}");
    }
}

#[test]
fn rejected_requests_do_not_open_circuit() {
    for status in [400, 404, 413, 422] {
        assert_eq!(three_calls(status, false), (status, 3), "status {status}");
        assert_eq!(three_calls(status, true), (status, 3), "stream, status {status}");
    }
}

#[test]
fn circuit_retries_after_cooldown() {
    let now = Arc::new(std::sync::atomic::AtomicU64::new(1_000_000));
    let clock = Arc::clone(&now);
    let cb = CircuitBreaker::new(2, 30_000, Arc::new(move || clock.load(Ordering::SeqCst)));
    cb.record_failure("p");
    assert!(cb.allow("p"));
    cb.record_failure("p");
    assert!(!cb.allow("p"));
    now.fetch_add(30_000, Ordering::SeqCst);
    assert!(cb.allow("p"), "cooldown over");
    cb.record_failure("p");
    assert!(!cb.allow("p"), "one more failure opens it again");
    now.fetch_add(30_000, Ordering::SeqCst);
    cb.record_success("p");
    cb.record_failure("p");
    assert!(cb.allow("p"), "success resets the count");
}

#[test]
fn fallback_skips_open_circuit() {
    let billing = BillingStore::default();
    let primary_calls = Arc::new(AtomicU32::new(0));
    let fallback_calls = Arc::new(AtomicU32::new(0));
    let p_calls = Arc::clone(&primary_calls);
    let f_calls = Arc::clone(&fallback_calls);

    let providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(FnProvider {
            id: "prim-open".into(),
            f: Box::new(move |_m, _msgs, _extras| {
                p_calls.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Err {
                    code: "provider_error".into(),
                    message: "should_not".into(),
                }
            }),
        }),
        Box::new(FnProvider {
            id: "fb-ok".into(),
            f: Box::new(move |model, _msgs, _extras| {
                f_calls.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Ok(ProviderResponse {
                    id: "ok".into(),
                    model: if model.is_empty() {
                        "aura-fallback".into()
                    } else {
                        model.to_string()
                    },
                    content: "circuit-skip".into(),
                    prompt_tokens: 1,
                    completion_tokens: 1,
                    provider: "fb-ok".into(),
                    tool_calls: None,
                    finish_reason: "stop".into(),
                })
            }),
        }),
    ];

    let cb = CircuitBreaker::new(1, 60_000, Arc::new(|| 1_000_000u64));
    cb.record_failure("prim-open");

    let res = chat_completions(
        "t-cb-fb",
        &json!({
            "model":"aura-default",
            "messages":[{"role":"user","content":"x"}]
        }),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        Some(&cb),
        None,
        None,
    );
    assert_eq!(res.status, 200);
    assert_eq!(
        primary_calls.load(Ordering::SeqCst),
        0,
        "open circuit must skip primary"
    );
    assert_eq!(fallback_calls.load(Ordering::SeqCst), 1);
    assert_eq!(res.body["aura"]["fallback_used"], true);
}

#[test]
fn tools_forwarded_and_tool_calls_preserved() {
    let billing = BillingStore::default();
    let saw_tools = Arc::new(AtomicU32::new(0));
    let saw = Arc::clone(&saw_tools);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(FnProvider {
        id: "toolful".into(),
        f: Box::new(move |_m, _msgs, extras| {
            if extras.get("tools").and_then(|t| t.as_array()).map(|a| !a.is_empty()) == Some(true)
            {
                saw.fetch_add(1, Ordering::SeqCst);
            }
            ProviderOutcome::Ok(ProviderResponse {
                id: "chatcmpl-tc".into(),
                model: "gemma".into(),
                content: "".into(),
                prompt_tokens: 1,
                completion_tokens: 1,
                provider: "toolful".into(),
                tool_calls: Some(json!([{
                    "id": "call_1",
                    "type": "function",
                    "function": {"name":"weather","arguments":"{\"latitude\":1.0}"}
                }])),
                finish_reason: "tool_calls".into(),
            })
        }),
    })];
    let res = chat_completions(
        "t-tools",
        &json!({
            "model":"m",
            "messages":[{"role":"user","content":"weather?"}],
            "tools":[{"type":"function","function":{"name":"weather","parameters":{"type":"object"}}}]
        }),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        None,
    );
    assert_eq!(res.status, 200);
    assert_eq!(saw_tools.load(Ordering::SeqCst), 1);
    assert_eq!(res.body["choices"][0]["finish_reason"], "tool_calls");
    assert_eq!(
        res.body["choices"][0]["message"]["tool_calls"][0]["function"]["name"],
        "weather"
    );
}

#[test]
fn exact_match_cache_hit_skips_upstream_and_billing() {
    let billing = BillingStore::default();
    let calls = Arc::new(AtomicU32::new(0));
    let c = Arc::clone(&calls);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(FnProvider {
        id: "p".into(),
        f: Box::new(move |model, _msgs, _extras| {
            c.fetch_add(1, Ordering::SeqCst);
            ProviderOutcome::Ok(ProviderResponse {
                id: "chatcmpl-1".into(),
                model: model.to_string(),
                content: "cached-body".into(),
                prompt_tokens: 5,
                completion_tokens: 7,
                provider: "p".into(),
                tool_calls: None,
                finish_reason: "stop".into(),
            })
        }),
    })];
    let cache = ResponseCache::with_default_ttl(Arc::new(|| 1_000_000u64));
    let body = json!({
        "model": "m1",
        "messages": [{"role":"user","content":"same"}],
        "temperature": 0.0
    });

    let miss = chat_completions(
        "t-cache",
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
    assert_eq!(miss.status, 200);
    assert_eq!(miss.body["aura"]["cache"]["hit"], false);
    assert_eq!(miss.body["aura"]["cache"]["kind"], "exact_match");
    assert!(miss.body["aura"]["cache"]["key"].as_str().unwrap().len() == 64);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(billing.usage("t-cache")["entries"].as_array().unwrap().len(), 1);

    let hit = chat_completions(
        "t-cache",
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
    assert_eq!(hit.status, 200);
    assert_eq!(hit.body["aura"]["cache"]["hit"], true);
    assert_eq!(hit.body["choices"][0]["message"]["content"], "cached-body");
    assert_eq!(calls.load(Ordering::SeqCst), 1, "provider must not be called on hit");
    assert_eq!(
        billing.usage("t-cache")["entries"].as_array().unwrap().len(),
        1,
        "billing must not re-record on hit"
    );

    let other = chat_completions(
        "t-other",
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
    assert_eq!(other.status, 200);
    assert_eq!(other.body["aura"]["cache"]["hit"], false);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn hard_budget_402_skips_provider_same_billing_sor() {
    let billing = BillingStore::default();
    let calls = Arc::new(AtomicU32::new(0));
    let c = Arc::clone(&calls);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(FnProvider {
        id: "p".into(),
        f: Box::new(move |model, _msgs, _extras| {
            c.fetch_add(1, Ordering::SeqCst);
            ProviderOutcome::Ok(ProviderResponse {
                id: "chatcmpl-b".into(),
                model: model.to_string(),
                content: "spent".into(),
                prompt_tokens: 1000,
                completion_tokens: 1000,
                provider: "p".into(),
                tool_calls: None,
                finish_reason: "stop".into(),
            })
        }),
    })];
    // Stub cost = 1000*1e-5 + 1000*3e-5 = 0.04 USD per call → cap equals one call.
    let clock = Arc::new(AtomicU32::new(1_000_000));
    let clock_ref = Arc::clone(&clock);
    let now = Arc::new(move || clock_ref.load(Ordering::SeqCst) as u64);
    let book = TenantBudgetBook::new(
        Some(BudgetPolicy {
            max_budget: 0.04,
            budget_duration_ms: 86_400_000,
            budget_duration: "1d".into(),
        }),
        now,
    );

    let first = chat_completions(
        "t-budget",
        &json!({"model":"m","messages":[{"role":"user","content":"a"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        Some(&book),
    );
    assert_eq!(first.status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let spent = billing.usage("t-budget")["cost_usd"].as_f64().unwrap();
    assert!((spent - 0.04).abs() < 1e-9);
    assert_eq!(
        billing.usage("t-budget")["entries"][0]["recorded_at_ms"],
        1_000_000
    );

    let blocked = chat_completions(
        "t-budget",
        &json!({"model":"m","messages":[{"role":"user","content":"b"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        Some(&book),
    );
    assert_eq!(blocked.status, 402);
    assert_eq!(blocked.body["error"], "budget_exceeded");
    assert_eq!(blocked.body["budget_duration"], "1d");
    assert!((blocked.body["cost_usd"].as_f64().unwrap() - 0.04).abs() < 1e-9);
    assert!((blocked.body["max_budget"].as_f64().unwrap() - 0.04).abs() < 1e-9);
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "provider must not be called when over budget"
    );
    assert_eq!(
        billing.usage("t-budget")["entries"].as_array().unwrap().len(),
        1,
        "blocked request must not record usage"
    );

    // Other tenant unaffected.
    let other = chat_completions(
        "t-other",
        &json!({"model":"m","messages":[{"role":"user","content":"c"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        Some(&book),
    );
    assert_eq!(other.status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[test]
fn budget_duration_window_resets_allowance() {
    let billing = BillingStore::default();
    let providers: Vec<Box<dyn ChatProvider>> =
        vec![Box::new(StubProvider::ok("p", "x"))];
    let clock = Arc::new(AtomicU32::new(1_000));
    let clock_ref = Arc::clone(&clock);
    let now = Arc::new(move || clock_ref.load(Ordering::SeqCst) as u64);
    let book = TenantBudgetBook::new(
        Some(BudgetPolicy {
            max_budget: 0.0005, // stub cost 10*1e-5 + 20*3e-5 = 0.0007 → first call exceeds for 2nd
            budget_duration_ms: 1_000,
            budget_duration: "1s".into(),
        }),
        now,
    );

    let a = chat_completions(
        "t-win",
        &json!({"model":"m","messages":[{"role":"user","content":"a"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        Some(&book),
    );
    assert_eq!(a.status, 200);

    let blocked = chat_completions(
        "t-win",
        &json!({"model":"m","messages":[{"role":"user","content":"b"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        Some(&book),
    );
    assert_eq!(blocked.status, 402);

    clock.store(1_000 + 1_001, Ordering::SeqCst);
    let after = chat_completions(
        "t-win",
        &json!({"model":"m","messages":[{"role":"user","content":"c"}]}),
        None,
        &tiers(),
        &providers,
        &billing,
        None,
        None,
        None,
        Some(&book),
    );
    assert_eq!(after.status, 200, "window roll must allow spend again");
    assert_eq!(
        billing.usage("t-win")["entries"].as_array().unwrap().len(),
        2
    );
}

#[test]
fn an_answer_cut_at_the_limit_is_passed_on_but_not_reused() {
    let calls = Arc::new(AtomicU32::new(0));
    let c = Arc::clone(&calls);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(FnProvider {
        id: "p".into(),
        f: Box::new(move |model, _msgs, _extras| {
            c.fetch_add(1, Ordering::SeqCst);
            let mut r = ProviderResponse::text("x", model, "바다는 인", "p");
            r.finish_reason = "length".into();
            r.completion_tokens = 4096;
            ProviderOutcome::Ok(r)
        }),
    })];
    let billing = BillingStore::default();
    let cache = ResponseCache::with_default_ttl(Arc::new(|| 1_000_000u64));
    let body = json!({"model":"m","messages":[{"role":"user","content":"long story"}]});
    for _ in 0..2 {
        let res = chat_completions("t", &body, None, &tiers(), &providers, &billing, None, None, Some(&cache), None);
        assert_eq!(res.body["choices"][0]["finish_reason"], "length");
        assert_eq!(res.body["choices"][0]["message"]["content"], "바다는 인");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    assert!(cache.is_empty());
    assert_eq!(billing.usage("t")["completion_tokens"], 8192, "the tokens were still used");
}

#[test]
fn aura_only_4xx_does_not_fall_back() {
    for status in [400u16, 401, 403, 404, 413, 422] {
        let (primary, primary_calls) = http_json_provider(status, "{}");
        let (fallback, fallback_calls) = http_json_provider(200, &chat_ok_json("from-fallback"));
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(OpenAiCompatProvider::new("primary", primary, None, None)),
            Box::new(OpenAiCompatProvider::new("fallback", fallback, None, None)),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"m","messages":[{"role":"user","content":"x"}]});
        let out = chat_completions(
            "t", &body, None, &tiers(), &providers, &billing, None, None, None, None,
        );
        assert_eq!(out.status, status, "status {status} body {}", out.body);
        assert_eq!(out.body["error"], "provider_rejected");
        assert_eq!(primary_calls.load(Ordering::SeqCst), 1, "status {status}");
        assert_eq!(
            fallback_calls.load(Ordering::SeqCst),
            0,
            "4xx {status} must not call the next provider"
        );
    }
}

#[test]
fn aura_only_408_429_falls_back() {
    for status in [408u16, 429] {
        let (primary, primary_calls) = http_json_provider(status, "{}");
        let (fallback, fallback_calls) = http_json_provider(200, &chat_ok_json("from-fallback"));
        let providers: Vec<Box<dyn ChatProvider>> = vec![
            Box::new(OpenAiCompatProvider::new("primary", primary, None, None)),
            Box::new(OpenAiCompatProvider::new("fallback", fallback, None, None)),
        ];
        let billing = BillingStore::default();
        let body = json!({"model":"m","messages":[{"role":"user","content":"x"}]});
        let out = chat_completions(
            "t", &body, None, &tiers(), &providers, &billing, None, None, None, None,
        );
        assert_eq!(out.status, 200, "status {status} body {}", out.body);
        assert_eq!(out.body["choices"][0]["message"]["content"], "from-fallback");
        assert_eq!(out.body["aura"]["fallback_used"], true);
        assert_eq!(primary_calls.load(Ordering::SeqCst), 1, "status {status}");
        assert_eq!(fallback_calls.load(Ordering::SeqCst), 1, "status {status}");
    }
}

#[test]
fn aura_profile_caches_omitted_temperature_tool_calls_and_fallback() {
    let billing = BillingStore::default();
    let calls = Arc::new(AtomicU32::new(0));
    let c = Arc::clone(&calls);
    let providers: Vec<Box<dyn ChatProvider>> = vec![Box::new(FnProvider {
        id: "p".into(),
        f: Box::new(move |model, _msgs, extras| {
            c.fetch_add(1, Ordering::SeqCst);
            let mut r = ProviderResponse::text("chatcmpl-1", model, "cached-omit", "p");
            if extras.get("tools").is_some() {
                r.tool_calls = Some(json!([{
                    "id": "call_1",
                    "type": "function",
                    "function": {"name":"weather","arguments":"{}"}
                }]));
                r.finish_reason = "tool_calls".into();
                r.content.clear();
            }
            ProviderOutcome::Ok(r)
        }),
    })];
    let cache = ResponseCache::with_default_ttl(Arc::new(|| 1_000_000u64));
    let omitted = json!({"model":"m1","messages":[{"role":"user","content":"same"}]});
    let miss = chat_completions(
        "t-omit", &omitted, None, &tiers(), &providers, &billing, None, None, Some(&cache), None,
    );
    assert_eq!(miss.status, 200);
    assert_eq!(miss.body["aura"]["cache"]["hit"], false);
    let hit = chat_completions(
        "t-omit", &omitted, None, &tiers(), &providers, &billing, None, None, Some(&cache), None,
    );
    assert_eq!(hit.body["aura"]["cache"]["hit"], true);
    assert_eq!(calls.load(Ordering::SeqCst), 1, "omitted temperature must cache");

    let tools = json!({
        "model":"m1",
        "messages":[{"role":"user","content":"weather?"}],
        "tools":[{"type":"function","function":{"name":"weather","parameters":{"type":"object"}}}]
    });
    let tool_miss = chat_completions(
        "t-tools-cache", &tools, None, &tiers(), &providers, &billing, None, None, Some(&cache), None,
    );
    assert_eq!(tool_miss.body["choices"][0]["finish_reason"], "tool_calls");
    let tool_hit = chat_completions(
        "t-tools-cache", &tools, None, &tiers(), &providers, &billing, None, None, Some(&cache), None,
    );
    assert_eq!(tool_hit.body["aura"]["cache"]["hit"], true);
    assert_eq!(
        tool_hit.body["choices"][0]["message"]["tool_calls"][0]["function"]["name"],
        "weather"
    );

    let routed = json!({"model":"aura-auto","messages":[{"role":"user","content":"hi"}]});
    let auto_miss = chat_completions(
        "t-auto-cache", &routed, None, &tiers(), &providers, &billing, None, None, Some(&cache), None,
    );
    assert_eq!(auto_miss.body["model"], "model-cheap");
    let resolved = json!({"model":"model-cheap","messages":[{"role":"user","content":"hi"}]});
    let auto_hit = chat_completions(
        "t-auto-cache", &resolved, None, &tiers(), &providers, &billing, None, None, Some(&cache), None,
    );
    assert_eq!(
        auto_hit.body["aura"]["cache"]["hit"], true,
        "cache key must use the resolved model"
    );

    let stream_key = exact_match_cache_key(
        "t",
        "m",
        &[json!({"role":"user","content":"hi"})],
        &json!({"model":"m","messages":[{"role":"user","content":"hi"}],"stream": true}),
    );
    let plain_key = exact_match_cache_key(
        "t",
        "m",
        &[json!({"role":"user","content":"hi"})],
        &json!({"model":"m","messages":[{"role":"user","content":"hi"}]}),
    );
    assert_eq!(stream_key, plain_key, "stream is not part of the aura cache key");

    let fb_calls = Arc::new(AtomicU32::new(0));
    let f = Arc::clone(&fb_calls);
    let fallback_providers: Vec<Box<dyn ChatProvider>> = vec![
        Box::new(FnProvider {
            id: "primary".into(),
            f: Box::new(|_m, _msgs, _extras| ProviderOutcome::Err {
                code: "provider_http_error".into(),
                message: "503:down".into(),
            }),
        }),
        Box::new(FnProvider {
            id: "fallback".into(),
            f: Box::new(move |model, _msgs, _extras| {
                f.fetch_add(1, Ordering::SeqCst);
                ProviderOutcome::Ok(ProviderResponse::text("fb", model, "from-fallback", "fallback"))
            }),
        }),
    ];
    let fb_body = json!({"model":"m","messages":[{"role":"user","content":"fb"}]});
    let fb_miss = chat_completions(
        "t-fb-cache",
        &fb_body,
        None,
        &tiers(),
        &fallback_providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
    );
    assert_eq!(fb_miss.body["aura"]["fallback_used"], true);
    let fb_hit = chat_completions(
        "t-fb-cache",
        &fb_body,
        None,
        &tiers(),
        &fallback_providers,
        &billing,
        None,
        None,
        Some(&cache),
        None,
    );
    assert_eq!(fb_hit.body["aura"]["cache"]["hit"], true);
    assert_eq!(fb_calls.load(Ordering::SeqCst), 1, "Fallback responses must be stored");
}
