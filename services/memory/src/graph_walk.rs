//! Recall graph walk (read only): BM25/vector seed items → `memory_nodes` → defensive 1–2 hops over
//! valid `memory_edges` (out+in) → neighbour items as RRF candidates. Caps: ARCHITECTURE §6.2.4 ·
//! deploy/docs/memory-graph-traversal.md. Writes belong to [`crate::graph`].

use crate::store::{with_tenant_tx, PgClient, StoreError};
use crate::{
    GRAPH_MAX_DEPTH, GRAPH_MAX_EDGES_TOTAL, GRAPH_MAX_NODES_TOTAL, GRAPH_PER_HOP_LIMIT,
    GRAPH_SUPERNODE_DEGREE_CAP,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// RRF weight of the graph branch (DESIGN «fuse»).
pub const GRAPH_RRF_WEIGHT: f64 = 0.5;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WalkLimits {
    pub max_depth: u32,
    pub per_hop_limit: u32,
    pub supernode_degree_cap: u32,
    pub max_nodes_total: u32,
    pub max_edges_total: u32,
}

pub const GRAPH_LIMITS: WalkLimits = WalkLimits {
    max_depth: GRAPH_MAX_DEPTH,
    per_hop_limit: GRAPH_PER_HOP_LIMIT,
    supernode_degree_cap: GRAPH_SUPERNODE_DEGREE_CAP,
    max_nodes_total: GRAPH_MAX_NODES_TOTAL,
    max_edges_total: GRAPH_MAX_EDGES_TOTAL,
};

impl WalkLimits {
    /// Edges read per frontier node, directions and relations together.
    pub fn expand_limit_for_node(&self) -> u32 {
        self.per_hop_limit.min(self.supernode_degree_cap)
    }
}

/// Seed nodes of the hit items. `$1` tenant · `$2` jsonb item ids · `$3` limit.
const SEED_NODES_SQL: &str = r#"
SELECT n.id::text AS node_id, n.item_id::text AS item_id
  FROM memory_nodes n
 WHERE n.tenant_id = $1::uuid
   AND n.item_id = ANY(ARRAY(SELECT jsonb_array_elements_text($2::jsonb))::uuid[])
 LIMIT $3
"#;

/// One hop for a whole frontier. Each direction runs on its hot index (`idx_memory_edges_out/in`)
/// with its own `LIMIT`, so a hub never loads more than `$3` edges. `$1` tenant · `$2` jsonb
/// frontier node ids · `$3` per-node limit · `$4` edges left in the budget.
const NEIGHBORS_SQL: &str = r#"
SELECT f.node_id AS from_id, x.node_id, x.item_id
  FROM jsonb_array_elements_text($2::jsonb) WITH ORDINALITY AS f(node_id, ord)
 CROSS JOIN LATERAL (
   SELECT d.node_id, d.item_id FROM (
     (SELECT n.id::text AS node_id, n.item_id::text AS item_id
        FROM memory_edges e
        JOIN memory_nodes n ON n.id = e.target_node_id AND n.tenant_id = $1::uuid
       WHERE e.tenant_id = $1::uuid
         AND e.source_node_id = f.node_id::uuid
         AND e.valid_from <= now()
         AND (e.valid_until IS NULL OR e.valid_until > now())
       LIMIT $3)
     UNION ALL
     (SELECT n.id::text AS node_id, n.item_id::text AS item_id
        FROM memory_edges e
        JOIN memory_nodes n ON n.id = e.source_node_id AND n.tenant_id = $1::uuid
       WHERE e.tenant_id = $1::uuid
         AND e.target_node_id = f.node_id::uuid
         AND e.valid_from <= now()
         AND (e.valid_until IS NULL OR e.valid_until > now())
       LIMIT $3)
   ) d
   LIMIT $3
 ) x
 ORDER BY f.ord
 LIMIT $4
"#;

/// Neighbour items in the same scope and windows as BM25: nodes are shared by the tenant, the
/// items behind them are not. `$1` jsonb item ids · `$2` principal · `$3` session.
const NEIGHBOR_ITEMS_SQL: &str = r#"
SELECT i.id::text AS id, i.memory_type::text AS memory_type, i.content, i.session_id, i.created_at
  FROM memory_items i
 WHERE i.id = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb))::uuid[])
   AND i.memory_type IN ('episodic', 'long_term', 'semantic')
   AND i.valid_until IS NULL
   AND (i.memory_type <> 'episodic' OR i.created_at > now() - interval '24 months')
   AND (
         ($2::text IS NOT NULL AND i.principal_id = $2)
      OR ($3::text IS NOT NULL AND i.session_id = $3 AND i.principal_id IS NULL)
       )
   AND (i.session_id IS NULL OR NOT EXISTS (
     SELECT 1 FROM memory_chat_sessions m
     WHERE m.session_id = i.session_id
       AND EXISTS (
         SELECT 1 FROM source_meta src
         WHERE src.kind = 'agent'
           AND src.name = m.agent_name
           AND src.version = m.agent_version
           AND (
             src.ephemeral = true
             OR COALESCE((
               SELECT min(msg.created_at) FROM memory_chat_messages msg
               WHERE msg.session_id = m.session_id
             ), m.updated_at) < (
               SELECT min(aud.at) FROM control_audit aud
               WHERE aud.action = 'source.publish' AND aud.resource_id = src.id::text
             )
           )
       )
   ))
 ORDER BY i.created_at DESC
"#;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WalkStats {
    pub seeds: usize,
    pub nodes: usize,
    pub edges: usize,
    pub depth: u32,
    pub truncated: bool,
}

impl WalkStats {
    pub fn to_json(&self, state: &str) -> Value {
        json!({
            "state": state,
            "seeds": self.seeds,
            "nodes": self.nodes,
            "edges": self.edges,
            "depth": self.depth,
            "truncated": self.truncated,
        })
    }
}

/// Neighbour item ids in discovery order (seed items excluded) and what the walk read.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Walk {
    pub item_ids: Vec<String>,
    pub stats: WalkStats,
}

fn text(row: &Value, key: &str) -> Option<String> {
    row.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Bounded BFS. Must run inside the tenant transaction.
pub fn walk<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    seed_item_ids: &[String],
    limits: &WalkLimits,
) -> Result<Walk, StoreError> {
    let mut out = Walk::default();
    if seed_item_ids.is_empty() || limits.max_depth == 0 {
        return Ok(out);
    }
    let seed_rows = client.query(
        SEED_NODES_SQL,
        &[json!(tenant_id), json!(seed_item_ids), json!(limits.max_nodes_total)],
    )?;
    let seed_items: HashSet<&str> = seed_item_ids.iter().map(String::as_str).collect();
    let mut visited: HashSet<String> = HashSet::new();
    let mut frontier: Vec<String> = Vec::new();
    for id in seed_rows.iter().filter_map(|r| text(r, "node_id")) {
        if visited.insert(id.clone()) {
            frontier.push(id);
        }
    }
    out.stats.seeds = frontier.len();
    let per_node = limits.expand_limit_for_node() as usize;
    let mut found: HashSet<String> = HashSet::new();

    for depth in 1..=limits.max_depth {
        if frontier.is_empty() {
            break;
        }
        let left = (limits.max_edges_total as usize).saturating_sub(out.stats.edges);
        if left == 0 {
            out.stats.truncated = true;
            break;
        }
        let rows = client.query(
            NEIGHBORS_SQL,
            &[json!(tenant_id), json!(frontier), json!(per_node), json!(left)],
        )?;
        out.stats.depth = depth;
        out.stats.edges += rows.len();
        if rows.len() >= left {
            out.stats.truncated = true;
        }
        let mut per_from: HashMap<String, usize> = HashMap::new();
        let mut next = Vec::new();
        for row in &rows {
            if let Some(from) = text(row, "from_id") {
                let n = per_from.entry(from).or_default();
                *n += 1;
                if *n >= per_node {
                    out.stats.truncated = true;
                }
            }
            let Some(node) = text(row, "node_id") else { continue };
            if visited.contains(&node) {
                continue;
            }
            if visited.len() >= limits.max_nodes_total as usize {
                out.stats.truncated = true;
                break;
            }
            visited.insert(node.clone());
            next.push(node);
            if let Some(item) = text(row, "item_id") {
                if !seed_items.contains(item.as_str()) && found.insert(item.clone()) {
                    out.item_ids.push(item);
                }
            }
        }
        frontier = next;
    }
    out.stats.nodes = visited.len();
    Ok(out)
}

/// Graph candidates for recall, ranked by discovery order, in the caller's scope.
pub fn graph_candidates<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    principal_id: Option<&str>,
    session_id: Option<&str>,
    seed_item_ids: &[String],
) -> Result<(Vec<Value>, WalkStats), StoreError> {
    if seed_item_ids.is_empty() {
        return Ok((vec![], WalkStats::default()));
    }
    with_tenant_tx(client, tenant_id, |c| {
        let w = walk(c, tenant_id, seed_item_ids, &GRAPH_LIMITS)?;
        if w.item_ids.is_empty() {
            return Ok((vec![], w.stats));
        }
        let rows = c.query(
            NEIGHBOR_ITEMS_SQL,
            &[json!(w.item_ids), json!(principal_id), json!(session_id)],
        )?;
        let mut newest: HashMap<String, Value> = HashMap::new();
        for r in rows {
            if let Some(id) = text(&r, "id") {
                newest.entry(id).or_insert(r);
            }
        }
        let ranked = w.item_ids.iter().filter_map(|id| newest.remove(id)).collect();
        Ok((ranked, w.stats))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SUPERNODE_HUB_DEGREE;
    use std::time::{Duration, Instant};

    const T: &str = "11111111-1111-4111-8111-111111111111";

    /// In-memory graph that answers the walk SQL like PG would, `LIMIT`s included.
    #[derive(Default)]
    struct FakeGraph {
        /// node → item
        items: HashMap<String, String>,
        out: HashMap<String, Vec<String>>,
        inn: HashMap<String, Vec<String>>,
        rows: Vec<Value>,
        calls: Vec<(String, Vec<Value>)>,
        max_node_limit: u64,
        rows_returned: usize,
    }

    impl FakeGraph {
        fn node(&mut self, id: &str, item: Option<&str>) {
            if let Some(i) = item {
                self.items.insert(id.into(), i.into());
            }
        }
        fn edge(&mut self, a: &str, b: &str) {
            self.out.entry(a.into()).or_default().push(b.into());
            self.inn.entry(b.into()).or_default().push(a.into());
        }
        fn neighbor(&self, n: &str) -> Value {
            json!({"node_id": n, "item_id": self.items.get(n)})
        }
    }

    fn strs(v: &Value) -> Vec<String> {
        v.as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_string()).collect()
    }

    impl PgClient for FakeGraph {
        fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, StoreError> {
            self.calls.push((sql.to_string(), params.to_vec()));
            if sql == SEED_NODES_SQL {
                let want = strs(&params[1]);
                let mut seeds: Vec<(&String, &String)> =
                    self.items.iter().filter(|(_, i)| want.contains(i)).collect();
                seeds.sort();
                return Ok(seeds.iter().map(|(n, i)| json!({"node_id": n, "item_id": i})).collect());
            }
            if sql == NEIGHBORS_SQL {
                let per = params[2].as_u64().unwrap();
                let total = params[3].as_u64().unwrap() as usize;
                self.max_node_limit = self.max_node_limit.max(per);
                let mut rows = Vec::new();
                for from in strs(&params[1]) {
                    let empty = vec![];
                    let o = self.out.get(&from).unwrap_or(&empty).iter().take(per as usize);
                    let i = self.inn.get(&from).unwrap_or(&empty).iter().take(per as usize);
                    for n in o.chain(i).take(per as usize) {
                        let mut r = self.neighbor(n);
                        r["from_id"] = json!(from);
                        rows.push(r);
                    }
                }
                rows.truncate(total);
                self.rows_returned += rows.len();
                return Ok(rows);
            }
            if sql == NEIGHBOR_ITEMS_SQL {
                let want = strs(&params[0]);
                return Ok(self.rows.iter().filter(|r| want.contains(&r["id"].as_str().unwrap().to_string())).cloned().collect());
            }
            Ok(vec![])
        }
    }

    fn seeds(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn walk_follows_out_and_in_edges_to_depth_two_and_skips_seed_items() {
        let mut g = FakeGraph::default();
        g.node("s", Some("seed-item"));
        g.node("a", Some("ia"));
        g.node("b", Some("ib"));
        g.node("c", Some("ic"));
        g.node("d", Some("id"));
        g.node("s2", Some("seed-item"));
        g.edge("s", "a"); // out
        g.edge("b", "s"); // in
        g.edge("a", "c"); // depth 2
        g.edge("c", "d"); // depth 3: never
        g.edge("a", "s2"); // another node of a seed item
        let w = walk(&mut g, T, &seeds(&["seed-item"]), &GRAPH_LIMITS).unwrap();
        assert_eq!(w.item_ids, vec!["ia", "ib", "ic"]);
        assert_eq!(w.stats.depth, 2);
        assert!(!w.stats.truncated);
        assert_eq!(g.calls.iter().filter(|(s, _)| s == NEIGHBORS_SQL).count(), 2, "one query per hop");
    }

    #[test]
    fn visited_set_stops_cycles() {
        let mut g = FakeGraph::default();
        g.node("s", Some("seed"));
        g.node("a", Some("ia"));
        g.node("b", Some("ib"));
        g.edge("s", "a");
        g.edge("a", "b");
        g.edge("b", "s");
        g.edge("a", "s");
        let w = walk(&mut g, T, &seeds(&["seed"]), &GRAPH_LIMITS).unwrap();
        assert_eq!(w.item_ids, vec!["ia", "ib"]);
        assert_eq!(w.stats.nodes, 3);
        let second = &g.calls.iter().filter(|(s, _)| s == NEIGHBORS_SQL).nth(1).unwrap().1;
        assert!(!strs(&second[1]).contains(&"s".to_string()), "seed not expanded again");
    }

    #[test]
    fn node_and_edge_budgets_truncate() {
        let mut g = FakeGraph::default();
        g.node("s", Some("seed"));
        for i in 0..40 {
            let a = format!("a{i}");
            g.node(&a, Some(&format!("i{a}")));
            g.edge("s", &a);
            for j in 0..10 {
                let b = format!("b{i}-{j}");
                g.node(&b, Some(&format!("i{b}")));
                g.edge(&a, &b);
            }
        }
        let w = walk(&mut g, T, &seeds(&["seed"]), &GRAPH_LIMITS).unwrap();
        assert!(w.stats.truncated);
        assert!(w.stats.nodes <= GRAPH_MAX_NODES_TOTAL as usize, "{:?}", w.stats);
        assert!(w.stats.edges <= GRAPH_MAX_EDGES_TOTAL as usize, "{:?}", w.stats);
        let total = &g.calls.iter().filter(|(s, _)| s == NEIGHBORS_SQL).nth(1).unwrap().1[3];
        assert_eq!(total.as_u64().unwrap() as usize, GRAPH_MAX_EDGES_TOTAL as usize - 40, "edges left");
    }

    #[test]
    fn sql_reads_only_valid_edges_of_the_tenant_on_both_hot_indexes() {
        let valid = "e.valid_from <= now()\n         AND (e.valid_until IS NULL OR e.valid_until > now())";
        assert_eq!(NEIGHBORS_SQL.matches(valid).count(), 2, "out and in");
        assert_eq!(NEIGHBORS_SQL.matches("e.tenant_id = $1::uuid").count(), 2);
        assert_eq!(NEIGHBORS_SQL.matches("n.tenant_id = $1::uuid").count(), 2);
        assert!(NEIGHBORS_SQL.contains("e.source_node_id = f.node_id::uuid"));
        assert!(NEIGHBORS_SQL.contains("e.target_node_id = f.node_id::uuid"));
        assert_eq!(NEIGHBORS_SQL.matches("LIMIT $3").count(), 3);
        assert!(NEIGHBORS_SQL.contains("LIMIT $4"));
        assert!(!NEIGHBORS_SQL.to_uppercase().contains("RECURSIVE"));
        assert!(SEED_NODES_SQL.contains("n.tenant_id = $1::uuid") && SEED_NODES_SQL.contains("LIMIT $3"));
    }

    #[test]
    fn neighbor_items_are_scoped_like_bm25() {
        assert!(NEIGHBOR_ITEMS_SQL.contains("i.valid_until IS NULL"));
        assert!(NEIGHBOR_ITEMS_SQL.contains("i.principal_id = $2") && NEIGHBOR_ITEMS_SQL.contains("i.session_id = $3"));
        let window = format!("interval '{} months'", crate::ttl::EPISODIC_HOT_MONTHS);
        assert!(NEIGHBOR_ITEMS_SQL.contains(&format!("i.memory_type <> 'episodic' OR i.created_at > now() - {window}")));
    }

    #[test]
    fn candidates_keep_discovery_order_in_tenant_tx() {
        let mut g = FakeGraph::default();
        g.node("s", Some("seed"));
        g.node("a", Some("ia"));
        g.node("b", Some("ib"));
        g.edge("s", "a");
        g.edge("s", "b");
        let row = |id: &str, t: &str| json!({"id": id, "memory_type": "semantic", "content": id, "created_at": t});
        g.rows = vec![row("ib", "2"), row("ia", "2"), row("ia", "1")];
        let (items, stats) = graph_candidates(&mut g, T, Some("u1"), None, &seeds(&["seed"])).unwrap();
        let ids: Vec<&str> = items.iter().map(|r| r["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["ia", "ib"]);
        assert_eq!(items[0]["created_at"], json!("2"), "newest row of an id");
        assert_eq!(stats.seeds, 1);
        assert_eq!(g.calls.first().unwrap().0, "BEGIN");
        assert_eq!(g.calls.last().unwrap().0, "COMMIT");
        let scope = &g.calls.iter().find(|(s, _)| s == NEIGHBOR_ITEMS_SQL).unwrap().1;
        assert_eq!(scope[1..], [json!("u1"), Value::Null]);
    }

    #[test]
    fn no_seeds_reads_nothing() {
        let mut g = FakeGraph::default();
        let (items, _) = graph_candidates(&mut g, T, Some("u1"), None, &[]).unwrap();
        assert!(items.is_empty() && g.calls.is_empty());
    }

    fn hub_fixture() -> FakeGraph {
        let mut g = FakeGraph::default();
        g.node("hub", Some("hub-item"));
        for i in 0..SUPERNODE_HUB_DEGREE {
            let s = format!("spoke{i}");
            g.node(&s, Some(&format!("spoke-item{i}")));
            g.edge("hub", &s);
        }
        g
    }

    #[test]
    fn supernode_hub_walk_stays_within_caps() {
        let mut g = hub_fixture();
        let start = Instant::now();
        let w = walk(&mut g, T, &seeds(&["hub-item"]), &GRAPH_LIMITS).unwrap();
        let wall = start.elapsed();
        let cap = GRAPH_LIMITS.expand_limit_for_node() as usize;
        assert_eq!(cap, 50);
        assert!(w.item_ids.len() <= cap, "candidates {}", w.item_ids.len());
        assert!(w.stats.truncated);
        assert!(g.max_node_limit as usize <= cap, "edge LIMIT {}", g.max_node_limit);
        assert!(g.rows_returned < SUPERNODE_HUB_DEGREE as usize);
        assert!(w.stats.nodes <= GRAPH_MAX_NODES_TOTAL as usize);
        assert!(w.stats.edges <= GRAPH_MAX_EDGES_TOTAL as usize);
        assert!(wall < Duration::from_millis(2000), "{wall:?}");
    }

    #[test]
    fn supernode_uncapped_probe_explodes() {
        let mut g = hub_fixture();
        let off = WalkLimits {
            max_depth: 1,
            per_hop_limit: u32::MAX,
            supernode_degree_cap: u32::MAX,
            max_nodes_total: u32::MAX,
            max_edges_total: u32::MAX,
        };
        let w = walk(&mut g, T, &seeds(&["hub-item"]), &off).unwrap();
        assert_eq!(w.item_ids.len(), SUPERNODE_HUB_DEGREE as usize);
    }
}
