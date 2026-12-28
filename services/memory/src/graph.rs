//! memory_nodes / memory_edges INSERT + valid_until expire (ARCHITECTURE §1 #5 · §6.2.4).
//!
//! Write SoR: svc-memory `graph` module only. Walk/read stays in recall caps (§6.2.4).
//! Live sqlx Pooler wiring is a follow-up; RecordingClient owns the wire shape.

use crate::store::{with_tenant_tx, PgClient, StoreError};
use serde_json::{json, Value};
use std::collections::HashMap;
use thiserror::Error;

/// Idempotent node upsert — UNIQUE (tenant_id, entity_type, name).
pub const UPSERT_NODE_SQL: &str = "\
INSERT INTO memory_nodes (tenant_id, entity_type, name, props, item_id) \
VALUES ($1::uuid, $2, $3, $4::jsonb, $5::uuid) \
ON CONFLICT (tenant_id, entity_type, name) DO UPDATE SET \
  props = EXCLUDED.props, \
  item_id = COALESCE(EXCLUDED.item_id, memory_nodes.item_id) \
RETURNING id, entity_type, name";

/// Insert a directed edge (self-loop forbidden by DDL CHECK).
pub const INSERT_EDGE_SQL: &str = "\
INSERT INTO memory_edges (\
  tenant_id, source_node_id, target_node_id, relation_type, props, valid_from, valid_until\
) VALUES (\
  $1::uuid, $2::uuid, $3::uuid, $4, $5::jsonb, COALESCE($6::timestamptz, now()), $7::timestamptz\
) RETURNING id, source_node_id, target_node_id, relation_type, valid_until";

/// Soft-expire edge — moves row out of hot partial indexes (`valid_until IS NULL`).
pub const EXPIRE_EDGE_SQL: &str = "\
UPDATE memory_edges \
SET valid_until = now() \
WHERE id = $1::uuid AND (valid_until IS NULL OR valid_until > now()) \
RETURNING id, valid_until";

/// Expires the edge a closed fact left in its conversation.
const EXPIRE_FACT_EDGE_SQL: &str = "\
UPDATE memory_edges e SET valid_until = now() FROM memory_nodes s, memory_nodes o \
WHERE e.tenant_id = $1::uuid AND e.valid_until IS NULL AND e.props ->> 'session_id' = $2 \
  AND s.id = e.source_node_id AND o.id = e.target_node_id \
  AND lower(s.name) = lower($3) AND lower(e.relation_type) = lower($4) AND lower(o.name) = lower($5) \
RETURNING e.id";

/// `fact`: `{subject, predicate, object}` of the item that was closed.
pub fn expire_fact_edge<C: PgClient>(c: &mut C, tenant_id: &str, session_id: &Value, fact: &Value) -> Result<(), StoreError> {
    let params = [json!(tenant_id), session_id.clone(), fact["subject"].clone(), fact["predicate"].clone(), fact["object"].clone()];
    let rows = c.query(EXPIRE_FACT_EDGE_SQL, &params)?;
    for row in &rows {
        crate::audit::record(
            c,
            None,
            "graph",
            json!({ "op": "edge_expire", "edge_id": row.get("id").cloned().unwrap_or(Value::Null) }),
        )?;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntitySpec {
    pub entity_type: String,
    pub name: String,
    pub props: Value,
    pub item_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EdgeSpec {
    pub source_type: String,
    pub source_name: String,
    pub target_type: String,
    pub target_name: String,
    pub relation_type: String,
    pub props: Value,
    pub valid_from: Option<String>,
    pub valid_until: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GraphExtraction {
    pub entities: Vec<EntitySpec>,
    pub edges: Vec<EdgeSpec>,
    pub expire_edge_ids: Vec<String>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum GraphError {
    #[error("tenant_id_required")]
    TenantIdRequired,
    #[error("graph_empty")]
    GraphEmpty,
    #[error("entity_type_required")]
    EntityTypeRequired,
    #[error("entity_name_required")]
    EntityNameRequired,
    #[error("relation_type_required")]
    RelationTypeRequired,
    #[error("self_loop_forbidden")]
    SelfLoopForbidden,
    #[error("endpoint_missing")]
    EndpointMissing,
    #[error("query_failed:{0}")]
    QueryFailed(String),
}

impl GraphError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TenantIdRequired => "tenant_id_required",
            Self::GraphEmpty => "graph_empty",
            Self::EntityTypeRequired => "entity_type_required",
            Self::EntityNameRequired => "entity_name_required",
            Self::RelationTypeRequired => "relation_type_required",
            Self::SelfLoopForbidden => "self_loop_forbidden",
            Self::EndpointMissing => "endpoint_missing",
            Self::QueryFailed(_) => "graph_query_failed",
        }
    }

    pub fn status(&self) -> u16 {
        match self {
            Self::QueryFailed(_) => 500,
            _ => 400,
        }
    }
}

impl From<StoreError> for GraphError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::TenantIdRequired => Self::TenantIdRequired,
            StoreError::QueryFailed(s) => Self::QueryFailed(s),
            other => Self::QueryFailed(other.code().into()),
        }
    }
}

fn node_key(entity_type: &str, name: &str) -> String {
    format!("{entity_type}\0{name}")
}

/// Structured payload: `entities[]` / `edges[]` / `expire_edge_ids[]`, else heuristic `text`.
pub fn extract_from_payload(payload: &Value) -> Result<GraphExtraction, GraphError> {
    let has_structured = payload.get("entities").is_some()
        || payload.get("edges").is_some()
        || payload.get("expire_edge_ids").is_some();
    if has_structured {
        return parse_structured(payload);
    }
    let text = payload
        .get("text")
        .or_else(|| payload.get("content"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    Ok(extract_entities(text))
}

fn parse_structured(payload: &Value) -> Result<GraphExtraction, GraphError> {
    let mut out = GraphExtraction::default();
    if let Some(arr) = payload.get("entities").and_then(|v| v.as_array()) {
        for e in arr {
            let entity_type = e
                .get("entity_type")
                .or_else(|| e.get("type"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = e
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if entity_type.is_empty() {
                return Err(GraphError::EntityTypeRequired);
            }
            if name.is_empty() {
                return Err(GraphError::EntityNameRequired);
            }
            out.entities.push(EntitySpec {
                entity_type,
                name,
                props: e.get("props").cloned().unwrap_or_else(|| json!({})),
                item_id: e
                    .get("item_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
            });
        }
    }
    if let Some(arr) = payload.get("edges").and_then(|v| v.as_array()) {
        for e in arr {
            let relation_type = e
                .get("relation_type")
                .or_else(|| e.get("rel"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if relation_type.is_empty() {
                return Err(GraphError::RelationTypeRequired);
            }
            let (st, sn) = endpoint(e, "source")?;
            let (tt, tn) = endpoint(e, "target")?;
            out.edges.push(EdgeSpec {
                source_type: st,
                source_name: sn,
                target_type: tt,
                target_name: tn,
                relation_type,
                props: e.get("props").cloned().unwrap_or_else(|| json!({})),
                valid_from: e
                    .get("valid_from")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
                valid_until: e
                    .get("valid_until")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
            });
        }
    }
    if let Some(arr) = payload.get("expire_edge_ids").and_then(|v| v.as_array()) {
        for id in arr {
            if let Some(s) = id.as_str() {
                if !s.is_empty() {
                    out.expire_edge_ids.push(s.to_string());
                }
            }
        }
    }
    Ok(out)
}

fn endpoint(edge: &Value, key: &str) -> Result<(String, String), GraphError> {
    if let Some(obj) = edge.get(key) {
        if obj.is_object() {
            let t = obj
                .get("entity_type")
                .or_else(|| obj.get("type"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let n = obj
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if t.is_empty() {
                return Err(GraphError::EntityTypeRequired);
            }
            if n.is_empty() {
                return Err(GraphError::EntityNameRequired);
            }
            return Ok((t, n));
        }
    }
    let t_key = format!("{key}_type");
    let n_key = format!("{key}_name");
    let t = edge
        .get(&t_key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let n = edge
        .get(&n_key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if t.is_empty() {
        return Err(GraphError::EntityTypeRequired);
    }
    if n.is_empty() {
        return Err(GraphError::EntityNameRequired);
    }
    Ok((t, n))
}

/// Heuristic extract: `[[Type:Name]]` nodes and `[[A:x]]-rel->[[B:y]]` edges.
pub fn extract_entities(text: &str) -> GraphExtraction {
    let mut out = GraphExtraction::default();
    if text.trim().is_empty() {
        return out;
    }
    let mut seen = HashMap::<String, ()>::new();
    // edges first so we still collect endpoints
    let edge_re = regex_lite_edge(text);
    for (st, sn, rel, tt, tn) in edge_re {
        ensure_entity(&mut out, &mut seen, &st, &sn);
        ensure_entity(&mut out, &mut seen, &tt, &tn);
        out.edges.push(EdgeSpec {
            source_type: st,
            source_name: sn,
            target_type: tt,
            target_name: tn,
            relation_type: rel,
            props: json!({}),
            valid_from: None,
            valid_until: None,
        });
    }
    for (et, name) in regex_lite_nodes(text) {
        ensure_entity(&mut out, &mut seen, &et, &name);
    }
    out
}

fn ensure_entity(
    out: &mut GraphExtraction,
    seen: &mut HashMap<String, ()>,
    entity_type: &str,
    name: &str,
) {
    let k = node_key(entity_type, name);
    if seen.contains_key(&k) {
        return;
    }
    seen.insert(k, ());
    out.entities.push(EntitySpec {
        entity_type: entity_type.to_string(),
        name: name.to_string(),
        props: json!({}),
        item_id: None,
    });
}

/// Minimal scanner — avoid regex crate dependency; markers are ASCII.
fn regex_lite_nodes(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 4 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some((et, name, end)) = parse_marker(bytes, i + 2) {
                out.push((et, name));
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn regex_lite_edge(text: &str) -> Vec<(String, String, String, String, String)> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 8 < bytes.len() {
        if bytes[i] == b'[' && bytes[i + 1] == b'[' {
            if let Some((st, sn, after_src)) = parse_marker(bytes, i + 2) {
                if after_src < bytes.len() && bytes[after_src] == b'-' {
                    if let Some((rel, after_rel)) = parse_rel(bytes, after_src + 1) {
                        if after_rel + 1 < bytes.len()
                            && bytes[after_rel] == b'>'
                            && bytes[after_rel + 1] == b'['
                            && after_rel + 2 < bytes.len()
                            && bytes[after_rel + 2] == b'['
                        {
                            if let Some((tt, tn, end)) = parse_marker(bytes, after_rel + 3) {
                                out.push((st, sn, rel, tt, tn));
                                i = end;
                                continue;
                            }
                        }
                    }
                }
                i = after_src;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn parse_marker(bytes: &[u8], start: usize) -> Option<(String, String, usize)> {
    let mut j = start;
    while j < bytes.len() && bytes[j] != b':' {
        j += 1;
    }
    if j >= bytes.len() || j == start {
        return None;
    }
    let et = std::str::from_utf8(&bytes[start..j]).ok()?.to_string();
    let name_start = j + 1;
    let mut k = name_start;
    while k + 1 < bytes.len() {
        if bytes[k] == b']' && bytes[k + 1] == b']' {
            if k == name_start {
                return None;
            }
            let name = std::str::from_utf8(&bytes[name_start..k]).ok()?.to_string();
            return Some((et, name, k + 2));
        }
        k += 1;
    }
    None
}

fn parse_rel(bytes: &[u8], start: usize) -> Option<(String, usize)> {
    let mut j = start;
    while j < bytes.len() && bytes[j] != b'-' {
        j += 1;
    }
    if j >= bytes.len() || j == start {
        return None;
    }
    // expect `-rel->` already consumed leading `-` by caller; here we are inside rel until `-`
    // caller passes after first `-`; we read until `-` then expect `>`
    let rel = std::str::from_utf8(&bytes[start..j]).ok()?.to_string();
    if j + 1 < bytes.len() && bytes[j] == b'-' {
        return Some((rel, j + 1)); // position of `>`
    }
    None
}

fn validate_extraction(ex: &GraphExtraction) -> Result<(), GraphError> {
    if ex.entities.is_empty() && ex.edges.is_empty() && ex.expire_edge_ids.is_empty() {
        return Err(GraphError::GraphEmpty);
    }
    for e in &ex.entities {
        if e.entity_type.is_empty() {
            return Err(GraphError::EntityTypeRequired);
        }
        if e.name.is_empty() {
            return Err(GraphError::EntityNameRequired);
        }
    }
    for e in &ex.edges {
        if e.relation_type.is_empty() {
            return Err(GraphError::RelationTypeRequired);
        }
        if e.source_type == e.target_type && e.source_name == e.target_name {
            return Err(GraphError::SelfLoopForbidden);
        }
    }
    Ok(())
}

/// Graph write body — caller must already be inside `with_tenant_tx`.
pub fn write_graph_in_tx<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    extraction: &GraphExtraction,
) -> Result<Value, StoreError> {
    validate_extraction(extraction).map_err(|e| StoreError::QueryFailed(e.code().into()))?;
    let mut id_by_key: HashMap<String, String> = HashMap::new();
    let mut nodes_out = Vec::new();
    for ent in &extraction.entities {
        let params = vec![
            json!(tenant_id),
            json!(ent.entity_type),
            json!(ent.name),
            ent.props.clone(),
            json!(ent.item_id),
        ];
        let rows = client.query(UPSERT_NODE_SQL, &params)?;
        let id = rows
            .first()
            .and_then(|r| r.get("id"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        crate::audit::record(
            client,
            ent.item_id.as_deref(),
            "graph",
            json!({
                "op": "node_upsert",
                "entity_type": ent.entity_type,
                "name_sha256": crate::audit::sha256_hex(&ent.name),
                "node_id": id,
            }),
        )?;
        id_by_key.insert(node_key(&ent.entity_type, &ent.name), id.clone());
        nodes_out.push(json!({
            "id": id,
            "entity_type": ent.entity_type,
            "name": ent.name
        }));
    }
    for e in &extraction.edges {
        for (t, n) in [
            (e.source_type.as_str(), e.source_name.as_str()),
            (e.target_type.as_str(), e.target_name.as_str()),
        ] {
            let k = node_key(t, n);
            if id_by_key.contains_key(&k) {
                continue;
            }
            let params = vec![
                json!(tenant_id),
                json!(t),
                json!(n),
                json!({}),
                Value::Null,
            ];
            let rows = client.query(UPSERT_NODE_SQL, &params)?;
            let id = rows
                .first()
                .and_then(|r| r.get("id"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            crate::audit::record(
                client,
                None,
                "graph",
                json!({
                    "op": "node_upsert",
                    "entity_type": t,
                    "name_sha256": crate::audit::sha256_hex(n),
                    "node_id": id,
                }),
            )?;
            id_by_key.insert(k, id.clone());
            nodes_out.push(json!({
                "id": id,
                "entity_type": t,
                "name": n
            }));
        }
    }
    let mut edges_out = Vec::new();
    for e in &extraction.edges {
        let src = id_by_key
            .get(&node_key(&e.source_type, &e.source_name))
            .cloned()
            .ok_or_else(|| StoreError::QueryFailed("endpoint_missing".into()))?;
        let tgt = id_by_key
            .get(&node_key(&e.target_type, &e.target_name))
            .cloned()
            .ok_or_else(|| StoreError::QueryFailed("endpoint_missing".into()))?;
        if src == tgt {
            return Err(StoreError::QueryFailed("self_loop_forbidden".into()));
        }
        let params = vec![
            json!(tenant_id),
            json!(src),
            json!(tgt),
            json!(e.relation_type),
            e.props.clone(),
            json!(e.valid_from),
            json!(e.valid_until),
        ];
        let rows = client.query(INSERT_EDGE_SQL, &params)?;
        let edge_id = rows.first().and_then(|r| r.get("id")).cloned().unwrap_or(Value::Null);
        crate::audit::record(
            client,
            None,
            "graph",
            json!({
                "op": "edge_insert",
                "relation_type": e.relation_type,
                "edge_id": edge_id,
                "source_node_id": src,
                "target_node_id": tgt,
            }),
        )?;
        edges_out.push(json!({
            "id": edge_id,
            "source_node_id": src,
            "target_node_id": tgt,
            "relation_type": e.relation_type,
            "valid_until": rows.first().and_then(|r| r.get("valid_until")).cloned().unwrap_or(Value::Null)
        }));
    }
    let mut expired_out = Vec::new();
    for id in &extraction.expire_edge_ids {
        let rows = client.query(EXPIRE_EDGE_SQL, &[json!(id)])?;
        if !rows.is_empty() {
            crate::audit::record(
                client,
                None,
                "graph",
                json!({ "op": "edge_expire", "edge_id": id }),
            )?;
        }
        expired_out.push(json!({
            "id": id,
            "valid_until": rows.first().and_then(|r| r.get("valid_until")).cloned().unwrap_or(Value::Null)
        }));
    }
    Ok(json!({
        "status": "accepted",
        "nodes": nodes_out,
        "edges": edges_out,
        "expired": expired_out
    }))
}

/// Upsert nodes, insert edges, expire edges under tenant GUC in one transaction.
pub fn write_graph<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    extraction: &GraphExtraction,
) -> Result<Value, GraphError> {
    validate_extraction(extraction)?;
    with_tenant_tx(client, tenant_id, |c| write_graph_in_tx(c, tenant_id, extraction)).map_err(
        |e| match e {
            StoreError::QueryFailed(ref s) if s == "self_loop_forbidden" => {
                GraphError::SelfLoopForbidden
            }
            StoreError::QueryFailed(ref s) if s == "endpoint_missing" => GraphError::EndpointMissing,
            other => other.into(),
        },
    )
}

/// Extract + write in one step (entity path → graph reflection).
pub fn apply_entity_extraction<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    payload: &Value,
) -> Result<Value, GraphError> {
    let extraction = extract_from_payload(payload)?;
    write_graph(client, tenant_id, &extraction)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::RecordingClient;
    use crate::{
        GRAPH_MAX_DEPTH, GRAPH_MAX_EDGES_TOTAL, GRAPH_MAX_NODES_TOTAL, GRAPH_PER_HOP_LIMIT,
        GRAPH_SUPERNODE_DEGREE_CAP,
    };

    #[test]
    fn sql_contract_nodes_edges_expire() {
        assert!(UPSERT_NODE_SQL.contains("INSERT INTO memory_nodes"));
        assert!(UPSERT_NODE_SQL.contains("ON CONFLICT (tenant_id, entity_type, name)"));
        assert!(INSERT_EDGE_SQL.contains("INSERT INTO memory_edges"));
        assert!(INSERT_EDGE_SQL.contains("valid_until"));
        assert!(EXPIRE_EDGE_SQL.contains("UPDATE memory_edges"));
        assert!(EXPIRE_EDGE_SQL.contains("valid_until = now()"));
        assert!(!UPSERT_NODE_SQL.contains("SELECT $1"));
        assert!(!INSERT_EDGE_SQL.contains("WITH RECURSIVE"));
    }

    #[test]
    fn walk_caps_unchanged_by_write_module() {
        assert_eq!(GRAPH_MAX_DEPTH, 2);
        assert_eq!(GRAPH_PER_HOP_LIMIT, 50);
        assert_eq!(GRAPH_MAX_NODES_TOTAL, 100);
        assert_eq!(GRAPH_MAX_EDGES_TOTAL, 200);
        assert_eq!(GRAPH_SUPERNODE_DEGREE_CAP, 64);
    }

    #[test]
    fn heuristic_extract_nodes_and_edges() {
        let ex = extract_entities(
            "note [[Person:Alice]]-works_at->[[Org:Acme]] and [[Concept:Graph]]",
        );
        assert!(ex
            .entities
            .iter()
            .any(|e| e.entity_type == "Person" && e.name == "Alice"));
        assert!(ex
            .entities
            .iter()
            .any(|e| e.entity_type == "Org" && e.name == "Acme"));
        assert!(ex
            .entities
            .iter()
            .any(|e| e.entity_type == "Concept" && e.name == "Graph"));
        assert_eq!(ex.edges.len(), 1);
        assert_eq!(ex.edges[0].relation_type, "works_at");
    }

    #[test]
    fn write_graph_uses_guc_upsert_insert_expire() {
        let mut client = RecordingClient::default();
        let extraction = GraphExtraction {
            entities: vec![
                EntitySpec {
                    entity_type: "Person".into(),
                    name: "Alice".into(),
                    props: json!({}),
                    item_id: None,
                },
                EntitySpec {
                    entity_type: "Org".into(),
                    name: "Acme".into(),
                    props: json!({}),
                    item_id: None,
                },
            ],
            edges: vec![EdgeSpec {
                source_type: "Person".into(),
                source_name: "Alice".into(),
                target_type: "Org".into(),
                target_name: "Acme".into(),
                relation_type: "works_at".into(),
                props: json!({}),
                valid_from: None,
                valid_until: None,
            }],
            expire_edge_ids: vec!["eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee".into()],
        };
        let out = write_graph(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &extraction,
        )
        .unwrap();
        assert_eq!(out["status"], "accepted");
        assert_eq!(out["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(out["edges"].as_array().unwrap().len(), 1);
        assert_eq!(out["expired"].as_array().unwrap().len(), 1);
        assert_eq!(client.calls[0].0, "BEGIN");
        assert!(client.calls[1].0.contains("set_config('app.tenant_id'"));
        assert!(client.calls[1].0.contains(", true)"));
        assert!(client.calls.iter().any(|(s, _)| s.contains("INSERT INTO memory_nodes")));
        assert!(client.calls.iter().any(|(s, _)| s.contains("INSERT INTO memory_edges")));
        assert!(client
            .calls
            .iter()
            .any(|(s, _)| s.contains("UPDATE memory_edges") && s.contains("valid_until = now()")));
        let audits: Vec<_> = client
            .calls
            .iter()
            .filter(|(s, _)| s.contains("INSERT INTO memory_audit"))
            .collect();
        assert_eq!(audits.len(), 4); // 2 nodes + 1 edge + 1 expire
        for (_, params) in &audits {
            let blob = serde_json::to_string(params).unwrap();
            assert!(!blob.contains("Alice"), "{blob}");
            assert!(!blob.contains("Acme"), "{blob}");
            assert_eq!(params[1], json!("graph"));
        }
        assert_eq!(client.calls.last().unwrap().0, "COMMIT");
    }

    #[test]
    fn apply_entity_extraction_from_text_smoke() {
        let mut client = RecordingClient::default();
        let out = apply_entity_extraction(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &json!({"text":"[[Person:Bob]]-knows->[[Person:Carol]]"}),
        )
        .unwrap();
        assert_eq!(out["status"], "accepted");
        assert!(!out["edges"].as_array().unwrap().is_empty());
        let inserts: Vec<_> = client
            .calls
            .iter()
            .filter(|(s, _)| s.contains("INSERT INTO memory_"))
            .collect();
        assert!(inserts.len() >= 3); // 2 nodes + 1 edge
    }

    #[test]
    fn rejects_empty_graph() {
        let mut client = RecordingClient::default();
        let err = write_graph(
            &mut client,
            "22222222-2222-2222-2222-222222222222",
            &GraphExtraction::default(),
        )
        .unwrap_err();
        assert_eq!(err.code(), "graph_empty");
        assert!(client.calls.is_empty());
    }
}
