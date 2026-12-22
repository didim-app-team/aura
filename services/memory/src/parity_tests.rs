//! svc-memory handler guards parity — unit path uses RecordingClient (no live DSN).

use crate::*;
use serde_json::json;

#[test]
fn supernode_caps() {
    assert_eq!(SUPERNODE_HUB_DEGREE, 500);
    const {
        assert!(SUPERNODE_HUB_DEGREE > SUPERNODE_DEGREE_CAP);
        assert!(SUPERNODE_HUB_DEGREE > SUPERNODE_PER_HOP_LIMIT);
    }
    assert_eq!(SUPERNODE_DEGREE_CAP, 64);
    assert_eq!(SUPERNODE_PER_HOP_LIMIT, 50);
    assert_eq!(GRAPH_MAX_DEPTH, 2);
    assert_eq!(GRAPH_PER_HOP_LIMIT, 50);
    assert_eq!(GRAPH_MAX_NODES_TOTAL, 100);
    assert_eq!(GRAPH_MAX_EDGES_TOTAL, 200);
    assert_eq!(GRAPH_SUPERNODE_DEGREE_CAP, 64);
}

#[test]
fn pipeline_subjects_order() {
    assert_eq!(STORE_TASK, "aura.tasks.memory.store");
    assert_eq!(EMBED_TASK, "aura.tasks.memory.embed");
    assert_eq!(RECALL_RPC, "aura.rpc.memory.recall");
    assert_eq!(CONSOLIDATE_TASK, "aura.tasks.memory.consolidate");
    assert_eq!(GRAPH_WRITE_TASK, "aura.tasks.memory.graph_write");
    assert_eq!(TTL_TASK, "aura.tasks.memory.ttl");
    assert_eq!(ARCHIVE_TASK, "aura.tasks.memory.archive");
    assert_eq!(OBJECT_GC_TASK, "aura.tasks.memory.object_gc");
}

#[test]
fn short_term_embed_skip_and_guc() {
    assert!(should_skip_embed("short_term"));
    assert!(!should_skip_embed("episodic"));
    assert!(!should_skip_embed("semantic"));
    assert!(tenant_guc_sql().contains("set_config('app.tenant_id', $1, true)"));
    assert!(!tenant_guc_sql().contains(", false)"));
}

#[test]
fn object_gc_and_idempotency() {
    assert_eq!(
        idempotency_key(OBJECT_GC_TASK, "t", "2026-11-28"),
        "aura.tasks.memory.object_gc:t:2026-11-28"
    );
}

#[test]
fn wire_handlers_stub_ok() {
    use crate::handlers::*;
    // Serialize vs sqlx_client/pg_dsn tests that mutate AURA_DATABASE_*.
    let _g = crate::test_env_lock::lock();
    crate::test_env_lock::clear_database_env();
    let (st, body) = handle_store_request(
        br#"{"id":"11111111-1111-1111-1111-111111111111","tenant_id":"22222222-2222-2222-2222-222222222222","payload":{"items":[{"id":"33333333-3333-3333-3333-333333333333","kind":"episodic","content":"hi","created_at":"2026-11-28T00:00:00Z"}]}}"#,
    )
    .unwrap();
    assert_eq!(st, 200);
    assert!(body.contains("memory.stored"));
    assert!(body.contains("\"status\":\"accepted\""));
    assert!(!body.contains("accepted_stub"));

    // short_term embed: no PG, skipped
    let (st, body) = handle_embed_request(
        br#"{"id":"e1","tenant_id":"22222222-2222-2222-2222-222222222222","payload":{"items":[{"id":"1","kind":"short_term"}]}}"#,
    )
    .unwrap();
    assert_eq!(st, 200);
    assert!(body.contains("skipped_short_term"));
    assert!(!body.contains("accepted_stub"));

    // dims mismatch vs active pin (1024) → 400
    let (st, body) = handle_embed_request(
        br#"{"id":"e2","tenant_id":"22222222-2222-2222-2222-222222222222","payload":{"items":[{"id":"2","kind":"episodic","embedding":[0.1,0.2,0.3]}]}}"#,
    )
    .unwrap();
    assert_eq!(st, 400);
    assert!(body.contains("embedding_dims_mismatch"));

    // Gateway vector (1024) → UPSERT accepted
    let emb: Vec<f64> = (0..1024).map(|i| (i as f64) * 0.001).collect();
    let req = json!({
        "id": "e3",
        "tenant_id": "22222222-2222-2222-2222-222222222222",
        "payload": {
            "items": [{
                "id": "33333333-3333-3333-3333-333333333333",
                "kind": "episodic",
                "embedding": emb
            }]
        }
    });
    let (st, body) = handle_embed_request(&serde_json::to_vec(&req).unwrap()).unwrap();
    assert_eq!(st, 200);
    assert!(body.contains("memory.embedded"));
    assert!(body.contains("\"status\":\"accepted\""));
    assert!(body.contains("BAAI/bge-m3:1"));
    assert!(!body.contains("accepted_stub"));

    let (st, body) = handle_recall_request(br#"{"tenant_id":"t","query":"hi"}"#).unwrap();
    assert_eq!(st, 200);
    assert!(body.contains("hybrid_rrf"));

    // consolidate: soft_close + insert_promoted (no accepted_stub)
    let (st, body) = handle_consolidate_request(
        br#"{"id":"c1","tenant_id":"22222222-2222-2222-2222-222222222222","payload":{"from_type":"short_term","to_type":"episodic","reason":"session_boundary","item_id":"11111111-1111-1111-1111-111111111111","created_at":"2026-11-01T00:00:00.000Z"}}"#,
    )
    .unwrap();
    assert_eq!(st, 200);
    assert!(body.contains("memory.consolidated"));
    assert!(body.contains("\"status\":\"accepted\""));
    assert!(body.contains("soft_closed"));
    assert!(body.contains("insert_promoted") || body.contains("supersedes_id"));
    assert!(!body.contains("accepted_stub"));

    let (st, body) = handle_consolidate_request(
        br#"{"id":"c2","tenant_id":"22222222-2222-2222-2222-222222222222","payload":{"from_type":"episodic","to_type":"long_term","reason":"similarity_only","item_id":"11111111-1111-1111-1111-111111111111","created_at":"2026-11-01T00:00:00.000Z"}}"#,
    )
    .unwrap();
    assert_eq!(st, 400);
    assert!(body.contains("similarity_only_forbidden"));

    // graph write: entity extract → nodes/edges (no accepted_stub)
    let (st, body) = handle_graph_write_request(
        br#"{"id":"g1","tenant_id":"22222222-2222-2222-2222-222222222222","payload":{"text":"[[Person:Alice]]-works_at->[[Org:Acme]]"}}"#,
    )
    .unwrap();
    assert_eq!(st, 200);
    assert!(body.contains("memory.graph_write.done"));
    assert!(body.contains("\"status\":\"accepted\""));
    assert!(body.contains("aura.tasks.memory.graph_write"));
    assert!(!body.contains("accepted_stub"));
}

#[test]
fn store_and_recall_helpers() {
    assert_eq!(
        store_item_kind(&json!({"kind":"episodic","text":"x"})),
        Some("episodic")
    );
    let plan = embed_plan(&[
        json!({"kind":"short_term","id":"1"}),
        json!({"kind":"episodic","id":"2"}),
    ]);
    assert_eq!(plan.skip_ids, vec!["1"]);
    assert_eq!(plan.embed_ids, vec!["2"]);

    let recall = recall_request_ok(&json!({
        "tenant_id":"t","query":"hello","limit":10
    }));
    assert!(recall);
    assert!(!recall_request_ok(&json!({"tenant_id":"t"})));
}

#[test]
fn capture_subjects_and_no_inline_sql() {
    use crate::capture::*;
    assert_eq!(TASK_SUBJECT, "aura.tasks.memory.capture");
    assert_eq!(DONE_SUBJECT, "aura.events.memory.capture.done");
    assert_eq!(ERROR_SUBJECT, "aura.events.memory.capture.error");
    // capture.rs must not inline SQL; live Pooler lives in sqlx_client/store modules.
    let lib = include_str!("capture.rs");
    assert!(!lib.contains("set_config"));
    assert!(!lib.contains("INSERT INTO"));
    assert!(!lib.contains("SELECT "));
}

#[test]
fn capture_topic_ltm_sequence() {
    use crate::capture::*;
    let _g = crate::test_env_lock::lock();
    crate::test_env_lock::clear_database_env();
    assert_eq!(extract_candidates("hi")[0]["memory_type"], "short_term");
    assert_eq!(
        extract_candidates_with_kind("trip", Some("episodic"))[0]["memory_type"],
        "episodic"
    );
    assert!(extract_candidates("   ").is_empty());
    assert_eq!(plan_embed("short_term")["status"], "skipped_short_term");
    assert_eq!(plan_embed("episodic")["status"], "accepted");
    assert_eq!(plan_store("episodic")["status"], "accepted");

    let env = handle_capture("tenant-a", "remember the meeting").unwrap();
    assert_eq!(env.event_type, "memory.capture.done");
    assert_eq!(env.tenant_id, "tenant-a");
    let items = env.payload["items"].as_array().unwrap();
    let emb = env.payload["embedded"].as_array().unwrap();
    assert!(items.len() >= 2);
    assert!(items.iter().any(|i| i["memory_type"] == "short_term"));
    assert!(items.iter().any(|i| i["memory_type"] == "episodic"));
    assert_eq!(emb.len(), items.len());
    assert!(emb.iter().any(|e| e["status"] == "skipped_short_term"));
    assert!(env.payload.get("topic").is_some());
    assert!(env.payload.get("triples").is_some());
    assert_eq!(handle_capture("t", "").unwrap_err(), CaptureError::TextRequired);
    assert_eq!(
        build_capture_done_envelope(
            "",
            json!({}),
            vec![],
            vec![],
            json!({}),
            vec![]
        )
        .unwrap_err(),
        CaptureError::TenantIdRequired
    );
}

#[test]
fn ttl_without_database_is_an_error_not_success() {
    let _g = crate::test_env_lock::lock();
    crate::test_env_lock::clear_database_env();
    let (st, body) = crate::handlers::handle_ttl_request(br#"{"id":"ttl:x","payload":{}}"#).unwrap();
    assert_eq!(st, 503);
    assert!(body.contains("memory.ttl.error") && body.contains("database_not_configured"));
    let (st, _) = crate::handlers::handle_ttl_request(br#"{"id":"ttl:x","payload":{"now":"nope"}}"#).unwrap();
    assert_eq!(st, 400);
}

#[test]
fn batch_jobs_reject_a_dry_run_that_is_not_a_boolean() {
    use crate::handlers::{handle_object_gc_request, handle_ttl_request};
    for payload in [
        r#"{"dry_run":"true"}"#,
        r#"{"dry_run":1}"#,
        r#"{"dry_run":null}"#,
        r#""dry_run""#,
    ] {
        let raw = format!(r#"{{"payload":{payload}}}"#);
        for handle in [handle_ttl_request, handle_object_gc_request] {
            let (st, body) = handle(raw.as_bytes()).unwrap();
            assert_eq!(st, 400, "{payload}");
            assert!(body.contains("dry_run_invalid"));
        }
    }
}

#[test]
fn object_gc_without_store_or_database_is_an_error() {
    use crate::handlers::handle_object_gc_request;
    let _g = crate::test_env_lock::lock();
    crate::test_env_lock::clear_database_env();
    let s3 = [
        ("AURA_S3_ENDPOINT", "http://127.0.0.1:1"),
        ("ACCESS_KEY_ID", "a"),
        ("ACCESS_SECRET_KEY", "s"),
    ];
    s3.iter().for_each(|(k, _)| std::env::remove_var(k));
    let (st, body) = handle_object_gc_request(b"{}").unwrap();
    assert_eq!(st, 503);
    assert!(body.contains("object_store_not_configured"));
    s3.iter().for_each(|(k, v)| std::env::set_var(k, v));
    let (st, body) = handle_object_gc_request(b"{}").unwrap();
    s3.iter().for_each(|(k, _)| std::env::remove_var(k));
    assert_eq!(st, 503);
    assert!(body.contains("database_not_configured"));
}
