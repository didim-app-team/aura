//! Recall graph walk against a real Postgres: the walk SQL itself, RLS, valid-edge predicate, out+in
//! and the per-node `LIMIT` on a hub. Ignored by default. Run through
//! `deploy/scripts/smoke-memory-lifecycle.sh`, which creates a throwaway database; it refuses any
//! database not named `aura_verify*`.

use aura_memory::graph_walk::{graph_candidates, GRAPH_LIMITS};
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::recall::{recall_items, RecallRequest};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use serde_json::{json, Value};

fn pg() -> SqlxClient {
    let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}
fn tenant() -> String {
    uuid::Uuid::now_v7().to_string()
}
fn one(c: &mut SqlxClient, t: &str, sql: &str, p: &[Value]) -> String {
    let rows = with_tenant_tx(c, t, |c| c.query(sql, p)).unwrap_or_else(|e| panic!("{sql}: {e}"));
    rows[0]["id"].as_str().unwrap().to_string()
}
/// A semantic item with its node; returns (item id, node id).
fn fact(c: &mut SqlxClient, t: &str, who: &str, content: &str) -> (String, String) {
    let item = one(
        c,
        t,
        "INSERT INTO memory_items (tenant_id, memory_type, principal_id, content) \
         VALUES ($1::uuid, 'semantic', $2, $3) RETURNING id::text AS id",
        &[json!(t), json!(who), json!(content)],
    );
    let node = one(
        c,
        t,
        "INSERT INTO memory_nodes (tenant_id, entity_type, name, item_id) \
         VALUES ($1::uuid, 'Fact', $2, $3::uuid) RETURNING id::text AS id",
        &[json!(t), json!(content), json!(item)],
    );
    (item, node)
}
fn edge(c: &mut SqlxClient, t: &str, from: &str, to: &str, valid_from: &str, valid_until: Option<&str>) {
    one(
        c,
        t,
        "INSERT INTO memory_edges (tenant_id, source_node_id, target_node_id, relation_type, valid_from, valid_until) \
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'related_to', now() + $4::interval, now() + $5::interval) \
         RETURNING id::text AS id",
        &[json!(t), json!(from), json!(to), json!(valid_from), json!(valid_until)],
    );
}
fn ids(rows: &[Value]) -> Vec<String> {
    let mut v: Vec<String> = rows.iter().map(|r| r["id"].as_str().unwrap().to_string()).collect();
    v.sort();
    v
}

#[test]
#[ignore]
fn walk_reads_valid_edges_both_ways_two_hops_in_scope() {
    let (mut c, t) = (pg(), tenant());
    let c = &mut c;
    let (seed, s) = fact(c, &t, "kim", "seed fact");
    let (a, na) = fact(c, &t, "kim", "out neighbour");
    let (b, nb) = fact(c, &t, "kim", "in neighbour");
    let (d2, n2) = fact(c, &t, "kim", "second hop");
    let (_, n3) = fact(c, &t, "kim", "third hop");
    let (_, other) = fact(c, &t, "lee", "someone else");
    let (_, expired) = fact(c, &t, "kim", "expired edge");
    let (_, later) = fact(c, &t, "kim", "edge not yet valid");
    edge(c, &t, &s, &na, "-1 hour", None);
    edge(c, &t, &nb, &s, "-1 hour", None);
    edge(c, &t, &na, &n2, "-1 hour", Some("1 day"));
    edge(c, &t, &n2, &n3, "-1 hour", None);
    edge(c, &t, &s, &other, "-1 hour", None);
    edge(c, &t, &s, &expired, "-2 hours", Some("-1 hour"));
    edge(c, &t, &s, &later, "1 hour", None);

    let (rows, stats) = graph_candidates(c, &t, Some("kim"), None, std::slice::from_ref(&seed)).unwrap();
    let mut want = vec![a, b, d2];
    want.sort();
    assert_eq!(ids(&rows), want, "{stats:?}");
    assert_eq!(stats.depth, 2);
    assert!(!stats.truncated);

    // Another tenant sees nothing through the same seed.
    let (rows, stats) = graph_candidates(c, &tenant(), Some("kim"), None, &[seed]).unwrap();
    assert!(rows.is_empty() && stats.seeds == 0);
}

#[test]
#[ignore]
fn hub_is_capped_by_the_query_and_recall_merges_neighbours() {
    let (mut c, t) = (pg(), tenant());
    let c = &mut c;
    let (hub_item, hub) = fact(c, &t, "kim", "supernode hub");
    for i in 0..120 {
        let (_, spoke) = fact(c, &t, "kim", &format!("spoke {i}"));
        edge(c, &t, &hub, &spoke, "-1 hour", None);
    }
    let (rows, stats) = graph_candidates(c, &t, Some("kim"), None, &[hub_item]).unwrap();
    let cap = GRAPH_LIMITS.expand_limit_for_node() as usize;
    assert_eq!(rows.len(), cap, "{stats:?}");
    assert!(stats.truncated);
    assert!(stats.edges <= GRAPH_LIMITS.max_edges_total as usize);

    let r = RecallRequest { tenant_id: &t, session_id: None, principal_id: Some("kim"), query: "supernode", top_k: 5 };
    let recall = recall_items(c, &r, None).unwrap();
    let sources: Vec<&str> = recall.items.iter().map(|i| i["source"].as_str().unwrap()).collect();
    assert_eq!(sources, ["bm25", "graph", "graph", "graph", "graph"], "{:?}", recall.items);
    assert_eq!(recall.graph["state"], json!("used"));
}

/// Nodes are shared by the tenant, so a walk can reach into any conversation.
#[test]
#[ignore]
fn walk_respects_who_owns_the_conversation() {
    let (mut c, t) = (pg(), tenant());
    let c = &mut c;
    one(
        c,
        &t,
        "INSERT INTO memory_chat_sessions (tenant_id, session_id, principal_id, agent_name, agent_version) \
         VALUES ($1::uuid, 's1', 'kim', 'a', '1') RETURNING id::text AS id",
        &[json!(t)],
    );
    let (kims, k) = fact(c, &t, "kim", "kiwi of kim");
    let (lees, l) = fact(c, &t, "lee", "lemon of lee");
    let (nameless, n) = fact(c, &t, "x", "said without a name in s1");
    let (strangers, s) = fact(c, &t, "lee", "said by lee in s1");
    one(
        c,
        &t,
        "UPDATE memory_items SET session_id = 's1', principal_id = CASE WHEN id = $1::uuid THEN NULL ELSE principal_id END \
         WHERE id IN ($1::uuid, $2::uuid) RETURNING id::text AS id",
        &[json!(nameless), json!(strangers)],
    );
    for from in [&k, &l] {
        for to in [&n, &s] {
            edge(c, &t, from, to, "-1 hour", None);
        }
    }
    let mut found = |who: Option<&str>, query: &str| {
        let r = RecallRequest { tenant_id: &t, session_id: Some("s1"), principal_id: who, query, top_k: 20 };
        ids(&recall_items(c, &r, None).unwrap().items)
    };
    let sorted = |mut v: Vec<String>| {
        v.sort();
        v
    };
    assert_eq!(found(Some("kim"), "kiwi"), sorted(vec![kims, nameless]), "the owner: not what lee said there");
    assert_eq!(found(Some("lee"), "lemon"), sorted(vec![lees, strangers]), "someone else: only their own");
    assert!(found(None, "lemon").is_empty(), "nobody in particular: nothing");
}
