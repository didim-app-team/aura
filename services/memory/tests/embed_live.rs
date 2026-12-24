//! Embeddings and vector recall against a real Postgres (pgvector) and the real model through the
//! LLM Gateway. Ignored by default. Run through `deploy/scripts/smoke-memory-lifecycle.sh`, which
//! creates a throwaway database; it refuses any database not named `aura_verify*`.

use aura_memory::embed::{embed_pending, run_embed, ActivePin, EmbedError, Embedder, GatewayEmbedder, Outcome};
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::recall::{recall_items, RecallRequest};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use serde_json::{json, Value};
use std::time::Duration;

fn pg() -> SqlxClient {
    let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}
fn gateway() -> GatewayEmbedder {
    GatewayEmbedder::from_env(Duration::from_secs(10)).expect("AURA_LLM_GATEWAY_URL required")
}
fn tenant() -> String {
    uuid::Uuid::now_v7().to_string()
}
fn sql(c: &mut SqlxClient, t: &str, sql: &str) -> Vec<Value> {
    with_tenant_tx(c, t, |c| c.query(sql, &[])).unwrap_or_else(|e| panic!("{sql}: {e}"))
}
fn add(c: &mut SqlxClient, t: &str, kind: &str, who: &str, content: &str) -> String {
    let q = "INSERT INTO memory_items (id, tenant_id, memory_type, principal_id, content) \
      VALUES (gen_random_uuid(), $1::uuid, $2::memory_type, $3, $4) RETURNING id::text AS id";
    let p = [json!(t), json!(kind), json!(who), json!(content)];
    let rows = with_tenant_tx(c, t, |c| c.query(q, &p)).unwrap();
    rows[0]["id"].as_str().unwrap().to_string()
}
fn all(c: &mut SqlxClient, e: &dyn Embedder, t: &str) -> Outcome {
    embed_pending(c, e, t, &ActivePin::from_env(), None).unwrap()
}
fn ask(c: &mut SqlxClient, e: &dyn Embedder, t: &str, who: &str, query: &str) -> Vec<Value> {
    let r = RecallRequest { tenant_id: t, session_id: None, principal_id: Some(who), query, top_k: 10 };
    let recall = recall_items(c, &r, Some(e)).unwrap();
    assert_eq!(recall.vector, "used");
    recall.items
}

/// Runs `f` while the "model" is working, then answers with a fixed direction.
struct During<F: Fn()>(F);
impl<F: Fn()> Embedder for During<F> {
    fn embed(&self, _: &str, pin: &ActivePin, texts: &[String]) -> Result<Vec<Vec<f64>>, EmbedError> {
        (self.0)();
        Ok(vec![unit(pin.dims, 0.0); texts.len()])
    }
}
/// Unit vector `angle` radians away from the first axis.
fn unit(dims: usize, angle: f64) -> Vec<f64> {
    let mut v = vec![0.0; dims];
    (v[0], v[1]) = (angle.cos(), angle.sin());
    v
}

#[test]
#[ignore]
fn finds_by_meaning_only_what_the_user_may_see() {
    let (mut c, g, t) = (pg(), gateway(), tenant());
    let allergy = add(&mut c, &t, "semantic", "kim", "땅콩을 먹으면 두드러기가 난다");
    add(&mut c, &t, "long_term", "kim", "매주 화요일 오전에 팀 회의가 있다");
    add(&mut c, &t, "semantic", "lee", "새우 알레르기가 있다");
    add(&mut c, &t, "short_term", "kim", "알레르기 이야기");
    let other = tenant();
    add(&mut c, &other, "semantic", "kim", "우유 알레르기가 있다");

    let first = all(&mut c, &g, &t);
    assert_eq!((first.embedded, first.changed, first.rejected.len()), (3, 0, 0), "short_term stays out");
    assert_eq!(all(&mut c, &g, &t), Outcome::default(), "nothing is embedded twice");
    all(&mut c, &g, &other);

    // No word in common, so BM25 cannot find it.
    let hits = ask(&mut c, &g, &t, "kim", "알레르기 있는 음식이 뭐야?");
    assert_eq!(hits[0]["id"], json!(allergy), "{hits:?}");
    assert_eq!(hits[0]["source"], "vector");
    assert!(hits.iter().all(|h| !h["content"].as_str().unwrap().contains("새우")), "another person's");
    assert!(hits.iter().all(|h| !h["content"].as_str().unwrap().contains("우유")), "another tenant's");

    sql(&mut c, &t, "UPDATE memory_items SET valid_until = now() WHERE principal_id = 'kim'");
    assert!(ask(&mut c, &g, &t, "kim", "알레르기 있는 음식이 뭐야?").is_empty(), "closed memories are gone");
}

#[test]
#[ignore]
fn too_long_text_does_not_stop_the_others() {
    let (mut c, g, t) = (pg(), gateway(), tenant());
    // Clipped to 8000 characters, but the model spells each of these out.
    let bad = add(&mut c, &t, "semantic", "kim", &"㈱½㎢".repeat(2700));
    add(&mut c, &t, "semantic", "kim", &"긴 한국어 문장입니다. ".repeat(2000));
    add(&mut c, &t, "semantic", "kim", "짧은 문장");
    let out = all(&mut c, &g, &t);
    assert_eq!((out.embedded, out.rejected), (2, vec![bad]));
}

#[test]
#[ignore]
fn change_or_erase_during_embedding_leaves_no_wrong_vector() {
    let (mut c, t) = (pg(), tenant());
    let vectors = "SELECT count(*) AS n FROM memory_embeddings";

    add(&mut c, &t, "semantic", "kim", "이전 내용");
    let change = During(|| {
        sql(&mut pg(), &t, "UPDATE memory_items SET content = '새 내용', updated_at = now()");
    });
    let out = embed_pending(&mut c, &change, &t, &ActivePin::from_env(), None).unwrap();
    assert_eq!((out.embedded, out.changed), (0, 1));
    assert_eq!(all(&mut c, &During(|| ()), &t).embedded, 1, "the new text is picked up next time");

    // A change whose transaction began before the embedding and ended after it.
    let mut slow = pg();
    slow.query("BEGIN", &[]).unwrap();
    slow.query("SELECT set_config('app.tenant_id', $1, true)", &[json!(t)]).unwrap();
    slow.query("SELECT now()", &[]).unwrap();
    sql(&mut c, &t, "UPDATE memory_items SET content = '중간 내용', updated_at = now()");
    assert_eq!(all(&mut c, &During(|| ()), &t).embedded, 1);
    slow.query("UPDATE memory_items SET content = '마지막 내용', updated_at = now()", &[]).unwrap();
    slow.query("COMMIT", &[]).unwrap();
    assert_eq!(all(&mut c, &During(|| ()), &t).embedded, 1, "late commit with an earlier clock");

    sql(&mut c, &t, "DELETE FROM memory_embeddings");
    let erase = During(|| {
        sql(&mut pg(), &t, "DELETE FROM memory_items");
    });
    let out = embed_pending(&mut c, &erase, &t, &ActivePin::from_env(), None).unwrap();
    assert_eq!((out.embedded, out.changed), (0, 1));
    assert_eq!(sql(&mut c, &t, vectors)[0]["n"], 0, "nothing of an erased row comes back");
}

#[test]
#[ignore]
fn ongoing_topic_uses_its_newest_row() {
    let (mut c, t) = (pg(), tenant());
    let id = add(&mut c, &t, "episodic", "kim", "처음 요약");
    sql(&mut c, &t, "INSERT INTO memory_items (id, tenant_id, memory_type, principal_id, content, created_at) \
        SELECT id, tenant_id, memory_type, principal_id, '다음 요약', created_at + interval '1 second' FROM memory_items");
    let e = During(|| ());
    assert_eq!(all(&mut c, &e, &t).embedded, 1);
    assert_eq!(all(&mut c, &e, &t).embedded, 0, "the older row must not win it back");
    let hits = ask(&mut c, &e, &t, "kim", "질문");
    assert_eq!((hits.len(), &hits[0]["id"], &hits[0]["content"]), (1, &json!(id), &json!("다음 요약")));
}

/// 5,000 closer vectors of a big tenant must not hide a small tenant's few (HNSW filters after the
/// index scan).
#[test]
#[ignore]
fn small_tenant_is_found_next_to_a_big_one() {
    let (mut c, small, big) = (pg(), tenant(), tenant());
    let fill = |c: &mut SqlxClient, t: &str, n: usize, from: f64| {
        sql(c, t, &format!(
            "WITH i AS (INSERT INTO memory_items (id, tenant_id, memory_type, principal_id, content) \
               SELECT gen_random_uuid(), '{t}', 'semantic', 'kim', 'row ' || g FROM generate_series(1, {n}) g \
               RETURNING id, tenant_id, memory_type, updated_at, split_part(content, ' ', 2)::int AS g) \
             INSERT INTO memory_embeddings (item_id, tenant_id, memory_type, model, version, model_key, dims, embedding, created_at) \
             SELECT id, tenant_id, memory_type, 'BAAI/bge-m3', '1', 'BAAI/bge-m3:1', 1024, \
               ('[' || cos({from} + g * 1e-5) || ',' || sin({from} + g * 1e-5) || repeat(',0', 1022) || ']')::halfvec, updated_at FROM i"
        ));
    };
    fill(&mut c, &big, 5000, 0.0);
    fill(&mut c, &small, 5, 0.9);
    let e = During(|| ());
    assert_eq!(ask(&mut c, &e, &small, "kim", "질문").len(), 5);
    let started = std::time::Instant::now();
    assert_eq!(ask(&mut c, &e, &big, "kim", "질문").len(), 10);
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
}

/// The two handlers the deployed programs run, one after the other.
#[test]
#[ignore]
fn a_captured_turn_is_found_by_meaning_in_the_next_conversation() {
    let t = tenant();
    let turn = json!({"id": "turn-1", "tenant_id": t, "payload": {
        "session_id": "s1", "principal_id": "kim", "recent_turns": [
            {"role": "user", "content": "땅콩을 먹으면 두드러기가 나니까 기억해 줘"},
            {"role": "assistant", "content": "네, 땅콩은 피하겠습니다."}]}});
    let (status, body) = aura_memory::capture::handle_capture_request(turn.to_string().as_bytes()).unwrap();
    let done: Value = serde_json::from_str(&body).unwrap();
    assert_eq!((status, &done["payload"]["embedding"]["status"]), (200, &json!("done")), "{body}");
    assert!(done["payload"]["embedding"]["embedded"].as_u64().unwrap() > 0, "{body}");

    let ask = json!({"tenant_id": t, "session_id": "s2", "principal_id": "kim", "query": "알레르기 있는 음식이 뭐야?"});
    let (status, body) = aura_memory::handlers::handle_recall_request(ask.to_string().as_bytes()).unwrap();
    let found: Value = serde_json::from_str(&body).unwrap();
    assert_eq!((status, &found["payload"]["vector"]), (200, &json!("used")), "{body}");
    assert_eq!(found["payload"]["items"][0]["source"], "vector", "{body}");
    assert!(body.contains("땅콩"), "{body}");
}

/// Last by name: sees the rows of the other tests' tenants.
#[test]
#[ignore]
fn zz_job_covers_every_tenant_and_dry_run_changes_nothing() {
    let (mut c, pin, a, b) = (pg(), ActivePin::from_env(), tenant(), tenant());
    let e = During(|| ());
    run_embed(&mut c, &e, &pin, false).unwrap();
    for t in [&a, &b] {
        add(&mut c, t, "semantic", "kim", "내용");
    }
    let dry = run_embed(&mut c, &e, &pin, true).unwrap();
    assert_eq!((dry.pending, dry.total.embedded), (2, 0));
    let real = run_embed(&mut c, &e, &pin, false).unwrap();
    assert_eq!((real.total.embedded, real.failed.len()), (2, 0));
    assert_eq!(run_embed(&mut c, &e, &pin, true).unwrap().pending, 0);
    // Active model changes: everything is made again under the new key.
    let next = ActivePin { version: "2".into(), model_key: "BAAI/bge-m3:2".into(), ..pin };
    assert!(run_embed(&mut c, &e, &next, true).unwrap().pending >= 2);
}
