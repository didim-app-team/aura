//! Node `gateway.selftest.js` parity — cluster-free (Phase 2A TDD).

use crate::*;
use serde_json::json;
use std::sync::Arc;

fn principal(id: &str, tenant: &str) -> Principal {
    Principal {
        id: id.into(),
        tenant_id: tenant.into(),
    }
}

fn limiter(kv: Arc<MemoryKv>, limits: Limits, now: u64) -> TenantRateLimiter {
    TenantRateLimiter::new(kv, limits, Arc::new(move || now))
}

#[test]
fn no_pg_in_gateway_crate() {
    let lib = include_str!("lib.rs");
    let rate = include_str!("rate_limit.rs");
    let main = include_str!("main.rs");
    for src in [lib, rate, main] {
        assert!(!src.contains("sqlx"));
        assert!(!src.contains("set_config"));
        assert!(!src.contains("AURA_DATABASE_HOST"));
    }
}

#[test]
fn run_id_uuidv7_and_exact_stream_subject() {
    let id = issue_run_id();
    assert!(is_uuid_v7(&id));
    assert_ne!(issue_run_id(), id);
    assert_eq!(
        build_stream_subject("019a0000-0000-7000-8000-000000000001").unwrap(),
        "aura.stream.019a0000-0000-7000-8000-000000000001"
    );
    assert_eq!(
        build_stream_subject("abc*").unwrap_err().message,
        "run_id_invalid"
    );
    let err = assert_exact_stream_subject(
        "aura.stream.>",
        "019a0000-0000-7000-8000-000000000001",
    )
    .unwrap_err();
    assert!(
        err.message == "stream_subject_mismatch" || err.message == "stream_wildcard_forbidden"
    );
}

#[test]
fn validate_principal_and_defaults() {
    assert!(validate_principal(None).is_err());
    assert!(validate_principal(Some(&principal("u", ""))).is_err());
    assert!(validate_principal(Some(&principal("u", "t"))).is_ok());
    assert_eq!(DEFAULT_RATE_PER_SEC, 10.0);
    assert_eq!(DEFAULT_BURST, 30.0);
    assert_eq!(DEFAULT_MAX_INFLIGHT, 20);
    assert!(STREAM_FRAME_TYPES.contains(&"token"));
    assert!(STREAM_FRAME_TYPES.contains(&"run.completed"));
}

#[tokio::test]
async fn submit_publish_and_identifiers_only() {
    let reg = RunRegistry::new();
    let kv = Arc::new(MemoryKv::new());
    let lim = limiter(kv, Limits::default(), 1_700_000_000_000);
    let p = principal("user-1", "tenant-a");
    let mut published = Vec::new();
    let out = submit_agent_invoke(
        &json!({
            "agent":"demo","version":"1.0.0","session_id":"sess-1","stream":true,
            "input":{"text":"hello"}
        }),
        &p,
        &reg,
        &lim,
        |subject, task| {
            published.push((subject, task));
            Ok(())
        },
    )
    .await
    .unwrap();
    assert!(is_uuid_v7(&out.run_id));
    assert!(out.stream);
    assert_eq!(out.stream_subject, build_stream_subject(&out.run_id).unwrap());
    assert_eq!(published.len(), 1);
    assert_eq!(published[0].0, TASK_AGENT_INVOKE);
    assert_eq!(published[0].1["run_id"], out.run_id);
    assert_eq!(published[0].1["runtime"], "nodejs");

    let err = submit_agent_invoke(
        &json!({"agent":"a","version":"1","bundle":{"uri":"x"}}),
        &p,
        &reg,
        &lim,
        |_s, _t| Ok(()),
    )
    .await
    .unwrap_err();
    assert_eq!(err.message, "identifiers_only");

    let client_runtime = submit_agent_invoke(
        &json!({"agent":"a","version":"1","runtime":"python"}),
        &p,
        &reg,
        &lim,
        |_s, _t| Ok(()),
    )
    .await
    .unwrap_err();
    assert_eq!(client_runtime.message, "identifiers_only");
}

#[tokio::test]
async fn submit_stamps_resolve_runtime_python() {
    let reg = RunRegistry::new();
    let kv = Arc::new(MemoryKv::new());
    let lim = limiter(kv, Limits::default(), 1_700_000_000_000);
    let p = principal("user-1", "tenant-a");
    let resolved = runtime_stamp_from_resolve(&json!({
        "type": "control.resolve.done",
        "runtime": "python",
        "source": { "runtime": "python" },
    }))
    .unwrap();
    assert_eq!(resolved.runtime, "python");

    let mut published = Vec::new();
    let out = submit_agent_invoke_with_runtime(
        &json!({"agent":"research-agent","version":"1-python","input":{"text":"hi"}}),
        &p,
        &reg,
        &lim,
        Some(&resolved),
        |subject, task| {
            published.push((subject, task));
            Ok(())
        },
    )
    .await
    .unwrap();
    assert!(is_uuid_v7(&out.run_id));
    assert_eq!(published[0].1["runtime"], "python");
    assert!(published[0].1.get("function").is_none());

    let not_found = runtime_stamp_from_resolve(&json!({
        "type": "control.resolve.error",
        "error": "source_not_found",
    }))
    .unwrap_err();
    assert_eq!(not_found.message, "source_not_found");
    assert_eq!(not_found.status, 404);
}

#[tokio::test]
async fn sse_ws_authorize_403_404_and_frames() {
    let reg = RunRegistry::new();
    let kv = Arc::new(MemoryKv::new());
    let lim = limiter(kv, Limits::default(), 1_700_000_000_000);
    let p = principal("user-1", "tenant-a");
    let other = principal("user-2", "tenant-a");
    let cross = principal("user-1", "tenant-b");

    let accepted = submit_agent_invoke(
        &json!({"agent":"demo","version":"1.0.0"}),
        &p,
        &reg,
        &lim,
        |_s, _t| Ok(()),
    )
    .await
    .unwrap();

    let (bridge, frames) = open_stream_bridge(
        &accepted.run_id,
        &p,
        &reg,
        Some(&lim),
        |subject, sink| {
            assert_eq!(subject, build_stream_subject(&accepted.run_id).unwrap());
            sink.push(json!({"type":"run.started","run_id": accepted.run_id}));
            sink.push(json!({"type":"token","text":"hi"}));
            sink.push(json!({"type":"run.completed"}));
        },
    )
    .await
    .unwrap();
    assert_eq!(bridge.subject, build_stream_subject(&accepted.run_id).unwrap());
    assert_eq!(
        frames
            .iter()
            .map(|f| f["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["run.started", "token", "run.completed"]
    );
    for t in frames.iter().filter_map(|f| f["type"].as_str()) {
        assert!(STREAM_FRAME_TYPES.contains(&t));
    }

    let forbid = open_stream_bridge(&accepted.run_id, &other, &reg, None, |_, _| {})
        .await
        .unwrap_err();
    assert_eq!(forbid.status, 403);
    assert_eq!(forbid.message, "principal_forbidden");

    let tenant_forbid = open_stream_bridge(&accepted.run_id, &cross, &reg, None, |_, _| {})
        .await
        .unwrap_err();
    assert_eq!(tenant_forbid.status, 403);

    let missing = open_stream_bridge(
        "019a0000-0000-7000-8000-00000000dead",
        &p,
        &reg,
        None,
        |_, _| {},
    )
    .await
    .unwrap_err();
    assert_eq!(missing.status, 404);
    assert_eq!(missing.message, "run_not_found");

    let ws_ok = authorize_ws(&accepted.run_id, &p, &reg).unwrap();
    assert!(ws_ok.starts_with("aura.stream."));
    assert_eq!(authorize_ws(&accepted.run_id, &other, &reg).unwrap_err().status, 403);

    let sse_line = format_sse_frame(&json!({"type":"TEXT_MESSAGE_CONTENT","delta":"x"}));
    assert!(sse_line.starts_with("data: "));
    assert!(sse_line.ends_with("\n\n"));
    let payload: Value =
        serde_json::from_str(sse_line.trim_start_matches("data: ").trim()).unwrap();
    assert_eq!(payload["type"], "TEXT_MESSAGE_CONTENT");
    assert_eq!(payload["delta"], "x");

    let sse = handle_sse_http(
        &accepted.run_id,
        &p,
        &reg,
        None,
        |_subject, sink| {
            sink.push(json!({"type":"token","text":"ok","message_id":"m1"}));
        },
    )
    .await;
    assert_eq!(sse.status, 200);
    assert_eq!(sse.content_type, "text/event-stream");
    assert!(sse
        .frames
        .iter()
        .any(|f| f.contains("\"type\":\"TEXT_MESSAGE_CONTENT\"")));
    assert!(sse.frames.iter().any(|f| f.contains("\"delta\":\"ok\"")));
    assert_eq!(accepted.protocol, "ag-ui");
    assert!(accepted.control_subject.starts_with("aura.control."));

    let (c_status, c_body) = handle_control_http(
        &accepted.run_id,
        &p,
        &reg,
        &json!({"type": "cancel"}),
        |_subj, payload| {
            assert_eq!(payload["type"], "cancel");
            Ok(())
        },
        None,
        None,
    )
    .await;
    assert_eq!(c_status, 202);
    assert_eq!(c_body["ok"], true);

    let deny = handle_sse_http(&accepted.run_id, &other, &reg, None, |_, _| {}).await;
    assert_eq!(deny.status, 403);
}

#[tokio::test]
async fn hitl_resume_is_recorded_before_it_is_passed_on() {
    let p = Principal { id: "u1".into(), tenant_id: "t1".into() };
    let other = Principal { id: "u2".into(), tenant_id: "t1".into() };
    let reg = RunRegistry::new();
    let run = issue_run_id();
    reg.register(&run, &p).unwrap();
    let expires = (chrono::Utc::now() + chrono::Duration::seconds(60)).to_rfc3339();
    reg.observe(&run, &json!({"type": "CUSTOM", "name": "hitl.request", "value": {
        "interrupt_id": "i1", "reason": "tool_call", "toolCallId": "c1", "expiresAt": expires,
        "metadata": {"server": "s", "version": "1", "tool": "t", "args": {}},
    }}));
    let reject = json!({"type": "hitl.resume", "interrupt_id": "i1", "approval": "forged",
                        "payload": {"decision": "reject"}});

    let (status, _) = handle_control_http(&run, &other, &reg, &reject, |_, _| panic!("sent"), None, None).await;
    assert_eq!(status, 403);

    // The record fails: nothing reaches the agent and the user can answer again.
    let mut seen = vec![];
    let (status, _) = handle_control_http(&run, &p, &reg, &reject, |s, _| { seen.push(s); Err("down".into()) }, None, None).await;
    assert_eq!((status, seen), (500, vec![EVENT_HITL_DECIDED.to_string()]));

    let mut sent = vec![];
    let (status, out) = handle_control_http(&run, &p, &reg, &reject, |s, m| { sent.push((s, m)); Ok(()) }, None, None).await;
    assert_eq!(status, 202);
    assert_eq!(sent[0].0, EVENT_HITL_DECIDED);
    assert_eq!(sent[1].0, format!("aura.control.{run}"));
    assert!(sent[1].1.get("approval").is_none(), "a proof sent by the client must be dropped");
    assert!(out["control"].get("approval").is_none());

    let (status, _) = handle_control_http(&run, &p, &reg, &reject, |_, _| panic!("sent"), None, None).await;
    assert_eq!(status, 409);
}

#[tokio::test]
async fn fair_queue_noisy_quiet_and_release() {
    let limits = Limits {
        rate_per_sec: 1.0,
        burst: 1.0,
        max_inflight: 1,
    };
    let kv = Arc::new(MemoryKv::new());
    let t = 1_700_000_000_000u64;
    let lim = limiter(Arc::clone(&kv), limits.clone(), t);
    let noisy = principal("noisy", "tenant-noisy");
    let quiet = principal("quiet", "tenant-quiet");
    let reg_a = RunRegistry::new();
    let reg_b = RunRegistry::new();

    let mut pubs_a = 0u32;
    let ok_a = submit_agent_invoke(
        &json!({"agent":"demo","version":"1.0.0"}),
        &noisy,
        &reg_a,
        &lim,
        |_s, _t| {
            pubs_a += 1;
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(pubs_a, 1);

    let mut must_not = false;
    let limited = submit_agent_invoke(
        &json!({"agent":"demo","version":"1.0.0"}),
        &noisy,
        &reg_a,
        &lim,
        |_s, _t| {
            must_not = true;
            Ok(())
        },
    )
    .await
    .unwrap_err();
    assert!(!must_not);
    assert_eq!(limited.status, 429);
    assert!(
        limited.message == "rate_limited" || limited.message == "max_inflight_exceeded"
    );

    let mut pubs_b = 0u32;
    submit_agent_invoke(
        &json!({"agent":"demo","version":"1.0.0"}),
        &quiet,
        &reg_b,
        &lim,
        |_s, _t| {
            pubs_b += 1;
            Ok(())
        },
    )
    .await
    .unwrap();
    assert_eq!(pubs_b, 1, "quiet tenant must still publish");

    lim.release("tenant-noisy", &ok_a.run_id).await;
    let lim2 = limiter(Arc::clone(&kv), limits, t + 2000);
    submit_agent_invoke(
        &json!({"agent":"demo","version":"1.0.0"}),
        &noisy,
        &reg_a,
        &lim2,
        |_s, _t| Ok(()),
    )
    .await
    .unwrap();

    let (st, body) = handle_submit_http(
        &json!({"agent":"demo","version":"1"}),
        &noisy,
        &RunRegistry::new(),
        &limiter(Arc::new(MemoryKv::new()), Limits {
            rate_per_sec: 1.0,
            burst: 1.0,
            max_inflight: 1,
        }, t),
        |_s, _t| Ok(()),
    )
    .await;
    assert_eq!(st, 202);
    assert!(body.get("run_id").is_some());

    assert!(is_terminal_invoke_event("aura.events.agent.invoke.done"));
    assert!(is_terminal_invoke_event("aura.events.agent.invoke.error"));
    assert!(is_terminal_stream_frame(&json!({"type":"run.completed"})));
    assert!(is_terminal_stream_frame(&json!({"type":"error"})));
    assert!(!is_terminal_invoke_event("aura.events.agent.invoke.other"));

    let kv_r = Arc::new(MemoryKv::new());
    let lim_r = limiter(Arc::clone(&kv_r), Limits::default(), t);
    lim_r.try_acquire("t", "r1").await.unwrap();
    let (ok, released) =
        release_inflight_from_event("aura.events.agent.invoke.done", "t", "r1", &lim_r).await;
    assert!(ok && released);
    let (ok2, released2) =
        release_inflight_from_event("aura.events.agent.invoke.done", "t", "r1", &lim_r).await;
    assert!(ok2 && !released2);
}

#[test]
fn inflight_is_held_while_the_task_will_be_retried() {
    let error = |will_retry: bool| {
        json!({"ok": false, "error": "fission_invoke_failed", "will_retry": will_retry,
               "tenant_id": "t", "payload": {"run_id": "r1"}})
    };
    assert_eq!(event_release_target(&error(true)), None);
    assert_eq!(event_release_target(&error(false)), Some(("t", "r1")));
    let done = json!({"tenant_id": "t", "payload": {"run_id": "r1"}});
    assert_eq!(event_release_target(&done), Some(("t", "r1")));
    assert_eq!(event_release_target(&json!({"error": "x"})), None);
}

#[tokio::test]
async fn quota_rpc_get_and_reset() {
    assert_eq!(RPC_GATEWAY_QUOTA, "aura.rpc.gateway.quota");
    let kv = Arc::new(MemoryKv::new());
    let lim = limiter(Arc::clone(&kv), Limits::default(), 1_700_000_000_000);

    let (st, body) = handle_quota_rpc(&json!({ "op": "get" }), &lim).await;
    assert_eq!(st, 400);
    assert_eq!(body["error"], "tenant_id_required");

    let (st, body) = handle_quota_rpc(
        &json!({ "op": "nope", "tenant_id": "tenant-q" }),
        &lim,
    )
    .await;
    assert_eq!(st, 400);
    assert_eq!(body["error"], "quota_op_invalid");

    let (st, body) = handle_quota_rpc(
        &json!({ "op": "get", "tenant_id": "tenant-q" }),
        &lim,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["tenant_id"], "tenant-q");
    assert_eq!(body["present"], false);
    assert_eq!(body["tokens"], DEFAULT_BURST);
    assert_eq!(body["limits"]["ratePerSec"], DEFAULT_RATE_PER_SEC);
    assert_eq!(body["limits"]["maxInflight"], DEFAULT_MAX_INFLIGHT);

    lim.try_acquire("tenant-q", "run-1").await.unwrap();
    let (st, body) = handle_quota_rpc(
        &json!({ "op": "get", "tenant_id": "tenant-q" }),
        &lim,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["present"], true);
    assert_eq!(body["inflight"], 1);
    assert_eq!(body["run_count"], 1);

    let (st, body) = handle_quota_rpc(
        &json!({ "op": "reset", "tenant_id": "tenant-q" }),
        &lim,
    )
    .await;
    assert_eq!(st, 200);
    assert_eq!(body["ok"], true);
    assert_eq!(body["reset"], true);
    let snap = lim.peek("tenant-q").await.unwrap();
    assert_eq!(snap.inflight, 0);
    assert_eq!(snap.run_count, 0);
    assert_eq!(snap.tokens, DEFAULT_BURST);
}

#[tokio::test]
async fn nats_connect_retries_then_succeeds() {
    use std::sync::atomic::{AtomicU32, Ordering};
    let calls = AtomicU32::new(0);
    let client = connect_with_retry(
        NatsConnectPolicy {
            max_attempts: 3,
            delay_ms: 1,
        },
        || async {
            let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
            if n < 3 {
                Err(format!("fail-{n}"))
            } else {
                Ok("nats-ok")
            }
        },
    )
    .await
    .expect("retry should succeed");
    assert_eq!(client, "nats-ok");
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn nats_connect_exhausts_attempts() {
    use std::sync::atomic::{AtomicU32, Ordering};
    let calls = AtomicU32::new(0);
    let err = connect_with_retry(
        NatsConnectPolicy {
            max_attempts: 2,
            delay_ms: 1,
        },
        || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err::<(), String>("down".into())
        },
    )
    .await
    .expect_err("should fail after max attempts");
    assert_eq!(err, "down");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn unreachable_quota_store_answers_503_and_publishes_nothing() {
    let lim = TenantRateLimiter::new(JetStreamKv::new(None), Limits::default(), Arc::new(|| 1));
    let (st, body) = handle_submit_http(
        &json!({"agent":"demo","version":"1"}),
        &principal("user-1", "tenant-a"),
        &RunRegistry::new(),
        &lim,
        |_s, _t| panic!("published without a quota decision"),
    )
    .await;
    assert_eq!(st, 503);
    assert_eq!(body, json!({"error": "quota_unavailable", "retry_after_ms": 1000}));

    for op in ["get", "reset"] {
        let (st, body) = handle_quota_rpc(&json!({"op": op, "tenant_id": "tenant-a"}), &lim).await;
        assert_eq!((st, &body["error"]), (503, &json!("quota_unavailable")));
    }
}
