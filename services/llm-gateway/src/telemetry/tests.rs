use super::*;
use opentelemetry_proto::tonic::trace::v1::status::StatusCode;
use serde_json::json;

fn headers(pairs: &[(&str, &str)]) -> axum::http::HeaderMap {
    let mut h = axum::http::HeaderMap::new();
    for (k, v) in pairs {
        h.insert(
            axum::http::HeaderName::from_bytes(k.as_bytes()).unwrap(),
            v.parse().unwrap(),
        );
    }
    h
}

const TP: &str = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

fn ok_body() -> serde_json::Value {
    json!({
        "model": "qwen3",
        "choices": [{"message": {"role": "assistant", "content": "hello"}}],
        "usage": {"prompt_tokens": 12, "completion_tokens": 5, "total_tokens": 17},
        "aura": {"provider": "vllm-a", "fallback_used": true, "route": {"tier": "fast"}, "cache": {"hit": false}},
    })
}

fn timing(first_ms: u64, last_ms: u64, end_ms: u64, stream: bool) -> Timing {
    let start = Instant::now();
    Timing {
        start,
        first: stream.then(|| start + Duration::from_millis(first_ms)),
        last: stream.then(|| start + Duration::from_millis(last_ms)),
        end: start + Duration::from_millis(end_ms),
    }
}

#[test]
fn ctx_from_headers() {
    let c = RequestCtx::from_headers(&headers(&[
        ("x-aura-tenant-id", "t1"),
        ("x-aura-session-id", "s1"),
        ("x-aura-run-id", "r1"),
        ("traceparent", TP),
        ("x-aura-capture-content", "true"),
    ]));
    assert_eq!(
        (c.tenant.as_str(), c.session.as_deref(), c.run.as_deref()),
        ("t1", Some("s1"), Some("r1"))
    );
    assert_eq!(c.parent.unwrap().span_id, "00f067aa0ba902b7");
    assert!(c.capture_content);
    let bare = RequestCtx::from_headers(&headers(&[
        ("traceparent", "junk"),
        ("x-aura-capture-content", "yes"),
    ]));
    assert_eq!(bare, RequestCtx::default());
}

#[test]
fn ttft_and_tpot() {
    let t = timing(100, 500, 520, true);
    assert_eq!(t.ttft_tpot(5), (100.0, Some(100.0)));
    assert_eq!(t.ttft_tpot(1), (100.0, None));
    assert_eq!(timing(0, 0, 300, false).ttft_tpot(5), (300.0, None));
}

#[test]
fn span_carries_context_tokens_route_and_engine() {
    let ctx = RequestCtx {
        tenant: "t1".into(),
        session: Some("s1".into()),
        run: Some("r1".into()),
        parent: Traceparent::parse(TP),
        capture_content: false,
    };
    let engine = EngineSnapshot {
        kind: "vllm".into(),
        kv_cache_usage_ratio: Some(0.42),
        queue_waiting: Some(3.0),
    };
    let req = json!({"model": "aura-auto", "messages": [{"role": "user", "content": "hi"}]});
    let s = llm_span(
        &ctx,
        &req,
        200,
        &ok_body(),
        &timing(100, 500, 520, true),
        Some(&engine),
    );
    assert_eq!(s.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(s.parent_span_id.as_deref(), Some("00f067aa0ba902b7"));
    assert_eq!(s.kind, SpanKind::Client);
    let a = &s.attributes;
    for (k, v) in [
        ("aura.tenant_id", json!("t1")),
        ("aura.session_id", json!("s1")),
        ("session.id", json!("s1")),
        ("aura.run_id", json!("r1")),
        ("openinference.span.kind", json!("LLM")),
        ("llm.model_name", json!("qwen3")),
        ("llm.provider", json!("vllm-a")),
        ("aura.llm.route", json!("fast")),
        ("aura.llm.fallback_used", json!(true)),
        ("aura.llm.cache_hit", json!(false)),
        ("llm.token_count.prompt", json!(12)),
        ("llm.token_count.completion", json!(5)),
        ("llm.token_count.total", json!(17)),
        ("llm.ttft_ms", json!(100.0)),
        ("llm.tpot_ms", json!(100.0)),
        ("llm.engine.kind", json!("vllm")),
        ("llm.engine.kv_cache_usage_ratio", json!(0.42)),
        ("llm.engine.queue_waiting", json!(3.0)),
    ] {
        assert_eq!(a.get(k), Some(&v), "{k}");
    }
    assert!(
        !a.contains_key("input.value") && !a.contains_key("output.value"),
        "no content without opt-in"
    );
    assert_eq!(s.status.as_ref().unwrap().0, StatusCode::Ok);
    let dur = s.end_ns - s.start_ns;
    assert!(dur >= 520_000_000, "span covers the request: {dur}");
}

#[test]
fn content_only_with_opt_in_and_redacted() {
    let ctx = RequestCtx {
        tenant: "t1".into(),
        capture_content: true,
        ..Default::default()
    };
    let req = json!({"messages": [{"role": "user", "content": "key sk-abcdefghijk"}]});
    let s = llm_span(&ctx, &req, 200, &ok_body(), &timing(0, 0, 10, false), None);
    let input = s.attributes["input.value"].as_str().unwrap();
    assert!(input.contains("***") && !input.contains("sk-abcdefghijk"));
    assert_eq!(s.attributes["output.value"], "hello");
}

#[test]
fn errors_and_cache_hits() {
    let ctx = RequestCtx {
        tenant: "t1".into(),
        ..Default::default()
    };
    let s = llm_span(
        &ctx,
        &json!({}),
        502,
        &json!({"error": "all_providers_failed"}),
        &Timing::new(),
        None,
    );
    assert_eq!(s.status.as_ref().unwrap().0, StatusCode::Error);
    assert_eq!(s.attributes["aura.error.code"], "all_providers_failed");
    assert_eq!(s.events[0].name, "exception");
    assert!(s.parent_span_id.is_none());

    let mut hit = ok_body();
    hit["aura"]["cache"]["hit"] = json!(true);
    let s = llm_span(&ctx, &json!({}), 200, &hit, &Timing::new(), None);
    assert_eq!(s.attributes["aura.llm.cache_hit"], true);
    assert!(
        !s.attributes.contains_key("llm.token_count.prompt"),
        "cache hit spends no tokens"
    );
}

#[test]
fn nopsy_hop_headers_are_recorded_on_the_span() {
    let ctx = RequestCtx {
        tenant: "t1".into(),
        ..Default::default()
    };
    let mut body = ok_body();
    body["aura"]["nopsy"] = json!({
        "request_id": "req-1",
        "resolved_model": "exaone",
        "backend_pool": "agg",
    });
    let s = llm_span(&ctx, &json!({}), 200, &body, &Timing::new(), None);
    assert_eq!(s.attributes["aura.nopsy.request_id"], "req-1");
    assert_eq!(s.attributes["aura.nopsy.resolved_model"], "exaone");
    assert_eq!(s.attributes["aura.nopsy.backend_pool"], "agg");
}

#[test]
fn prometheus_parse() {
    let text = "# HELP vllm:kv_cache_usage_perc x\n# TYPE vllm:kv_cache_usage_perc gauge\n\
        vllm:kv_cache_usage_perc{model_name=\"a\"} 0.25\nvllm:kv_cache_usage_perc{model_name=\"b\"} 0.5\n\
        vllm:num_requests_waiting{model_name=\"a\"} 2.0\nvllm:num_requests_waiting{model_name=\"b\"} 1\n\
        vllm:num_requests_running 9\nbroken line\nvllm:num_requests_waiting NaN\n";
    assert_eq!(
        parse_engine_metrics(
            text,
            "vllm:kv_cache_usage_perc",
            "vllm:num_requests_waiting"
        ),
        (Some(0.5), Some(3.0))
    );
    assert_eq!(
        parse_engine_metrics(
            "sglang:token_usage 0.7\n",
            "sglang:token_usage",
            "sglang:num_queue_reqs"
        ),
        (Some(0.7), None)
    );
}

#[test]
fn targets_from_providers_json() {
    let raw = r#"{"providers":[
        {"name":"v","kind":"vllm","baseUrl":"http://vllm:8000/v1"},
        {"name":"g","kind":"sglang","baseUrl":"http://sg:30000/v1/"},
        {"name":"o","kind":"ollama","baseUrl":"http://o:11434/v1"},
        {"name":"x","kind":"openai"},{"kind":"stub"},
        {"name":"n","kind":"nopsy","baseUrl":"http://nopsy:8080/v1"}]}"#;
    let t = engine_targets(raw);
    assert_eq!(t.len(), 3);
    assert!(t.iter().all(|target| target.kind != "nopsy"));
    assert_eq!(
        t[0].metrics_url.as_deref(),
        Some("http://vllm:8000/metrics")
    );
    assert_eq!(t[1].metrics_url.as_deref(), Some("http://sg:30000/metrics"));
    assert_eq!(
        (t[2].kind.as_str(), t[2].metrics_url.as_deref()),
        ("ollama", None)
    );
    assert!(engine_targets("not json").is_empty());
}

#[test]
fn engine_book_polls_metrics_in_background() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            use std::io::{Read, Write};
            let mut s = stream;
            let mut buf = [0u8; 1024];
            let _ = s.read(&mut buf);
            let body = "vllm:kv_cache_usage_perc 0.9\nvllm:num_requests_waiting 4\n";
            let _ = write!(
                s,
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });
    let book = EngineBook::default();
    book.start(
        vec![
            EngineTarget {
                provider: "v".into(),
                kind: "vllm".into(),
                metrics_url: Some(format!("http://127.0.0.1:{port}/metrics")),
            },
            EngineTarget {
                provider: "o".into(),
                kind: "ollama".into(),
                metrics_url: None,
            },
        ],
        Duration::from_millis(20),
    );
    assert_eq!(book.get("o").unwrap().kind, "ollama");
    for _ in 0..100 {
        if book.get("v").and_then(|s| s.kv_cache_usage_ratio).is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let v = book.get("v").unwrap();
    assert_eq!(
        (v.kv_cache_usage_ratio, v.queue_waiting),
        (Some(0.9), Some(4.0))
    );
    assert!(book.get("unknown").is_none());
}
