//! Unified capture persist — topic + memory_items + nodes/edges in one tenant TX.
//! Contract: deploy/docs/memory-capture-topic-ltm.md · ARCHITECTURE §1 #5/#9

use crate::chat_history::{
    insert_chat_messages_pg, may_use_session, upsert_chat_session_pg, ChatTurnMessage, UpsertChatSessionPg, NO_OWNER,
};
use crate::facts::{close_replaced, fact_parts, find_fact, link_replaced, lock_facts, verbalization, Known, Scope};
use crate::graph::{write_graph_in_tx, EdgeSpec, EntitySpec, GraphExtraction};
use crate::store::{replace_episodic_in_tx, upsert_item_in_tx, with_tenant_tx, PgClient, StoreError, StoreItem};
use crate::topic_summaries::{free_title, upsert_topic_summary, TopicSummaryRow};
use serde_json::{json, Value};
use uuid::Uuid;

/// One capture of a conversation at a time (until COMMIT).
const LOCK_SESSION_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended('memory_capture:' || $1 || ':' || $2, 0))";

/// Rows a turn leaves behind. Several places, because some of them expire or hold only the last turn.
const TURN_STORED_SQL: &str = "\
SELECT 1 AS hit FROM memory_items WHERE tenant_id = $1::uuid AND session_id = $2 AND metadata @> $4::jsonb \
UNION ALL SELECT 1 FROM memory_chat_messages WHERE tenant_id = $1::uuid AND session_id = $2 AND turn_id = $3 \
UNION ALL SELECT 1 FROM memory_topic_summaries WHERE tenant_id = $1::uuid AND session_id = $2 AND last_processed_turn_id = $3 \
LIMIT 1";

/// Before anything is written for a turn, and before the LLM is paid for it: is the conversation this
/// user's, and is the turn new?
pub fn check_turn<C: PgClient>(
    c: &mut C,
    tenant_id: &str,
    session_id: &str,
    principal_id: Option<&str>,
    turn_id: Option<&str>,
) -> Result<(), StoreError> {
    if !may_use_session(c, session_id, principal_id)? {
        return Err(StoreError::SessionOwnerMismatch);
    }
    if let Some(t) = turn_id {
        let params = [json!(tenant_id), json!(session_id), json!(t), json!({ "turn_id": t })];
        if !c.query(TURN_STORED_SQL, &params)?.is_empty() {
            return Err(StoreError::TurnAlreadyStored);
        }
    }
    Ok(())
}

fn nonblank(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// A fact needs two different things; the graph cannot hold anything else.
fn is_fact(triple: &Value) -> bool {
    let get = |k: &str| triple.get(k).and_then(Value::as_str).unwrap_or("").trim();
    let (s, o) = (get("subject"), get("object"));
    !s.is_empty() && !o.is_empty() && (s != o || get("subject_type") != get("object_type"))
}

#[derive(Debug, Clone, Default)]
pub struct PersistCaptureInput {
    pub topic: Option<TopicSummaryRow>,
    pub items: Vec<Value>,
    pub triples: Vec<Value>,
    pub session_id: Option<String>,
    /// Chat History catalog (memory_chat_sessions) — optional on capture.
    pub principal_id: Option<String>,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    /// Verbatim chat text (memory_chat_messages) — keyed by `turn_id` for idempotency.
    pub turn_id: Option<String>,
    pub messages: Vec<ChatTurnMessage>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PersistCaptureResult {
    pub topic: Option<Value>,
    pub items: Vec<Value>,
    pub graph: Value,
}

fn triples_to_extraction(triples: &[Value], semantic_item_ids: &[String]) -> GraphExtraction {
    let mut entities: Vec<EntitySpec> = Vec::new();
    let mut edges: Vec<EdgeSpec> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for (i, t) in triples.iter().enumerate() {
        let st = t
            .get("subject_type")
            .and_then(|v| v.as_str())
            .unwrap_or("Entity")
            .to_string();
        let sn = t
            .get("subject")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let ot = t
            .get("object_type")
            .and_then(|v| v.as_str())
            .unwrap_or("Entity")
            .to_string();
        let on = t
            .get("object")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let pred = t
            .get("predicate")
            .and_then(|v| v.as_str())
            .unwrap_or("relates_to")
            .to_string();
        if sn.is_empty() || on.is_empty() {
            continue;
        }
        let sk = format!("{st}\0{sn}");
        let ok = format!("{ot}\0{on}");
        let item_id = semantic_item_ids.get(i).cloned();
        if seen.insert(sk) {
            entities.push(EntitySpec {
                entity_type: st.clone(),
                name: sn.clone(),
                props: json!({}),
                item_id: item_id.clone(),
            });
        }
        if seen.insert(ok) {
            entities.push(EntitySpec {
                entity_type: ot.clone(),
                name: on.clone(),
                props: json!({}),
                item_id: None,
            });
        }
        edges.push(EdgeSpec {
            source_type: st,
            source_name: sn,
            target_type: ot,
            target_name: on,
            relation_type: pred,
            props: t.get("metadata").cloned().unwrap_or_else(|| json!({})),
            valid_from: None,
            valid_until: None,
        });
    }

    GraphExtraction {
        entities,
        edges,
        expire_edge_ids: vec![],
    }
}

/// Single-TX persist: topic row + items + graph derived from triples.
pub fn persist_capture_result<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    input: &PersistCaptureInput,
) -> Result<PersistCaptureResult, StoreError> {
    if tenant_id.trim().is_empty() {
        return Err(StoreError::TenantIdRequired);
    }
    let session = nonblank(&input.session_id).or(input.topic.as_ref().map(|t| t.session_id.as_str()));
    let mut triples: Vec<Value> = input.triples.iter().filter(|t| is_fact(t)).cloned().collect();

    with_tenant_tx(client, tenant_id, |c| {
        let mut out = PersistCaptureResult::default();
        let mut semantic_ids: Vec<String> = Vec::new();
        // The turn says when the user asked; compliance.erase judges rows by it (memory_source_time).
        let turn = nonblank(&input.turn_id);
        let stamp = |meta: &mut Value| {
            if let Some(t) = turn {
                if !meta.is_object() {
                    *meta = json!({});
                }
                meta["turn_id"] = json!(t);
            }
        };
        // Recall scopes durable memory by principal across sessions (DESIGN «Recall RPC»).
        let principal = nonblank(&input.principal_id);
        if let Some(s) = session {
            c.query(LOCK_SESSION_SQL, &[json!(tenant_id), json!(s)])?;
            check_turn(c, tenant_id, s, principal, turn)?;
        }
        let ongoing = input.topic.as_ref().and_then(|t| t.episodic_item_id.as_deref());

        // 1) items first so graph can link item_id
        for raw in &input.items {
            let mut item_val = raw.clone();
            if item_val.get("id").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                item_val["id"] = json!(Uuid::now_v7().to_string());
            }
            if let Some(p) = principal {
                if item_val.get("principal_id").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
                    item_val["principal_id"] = json!(p);
                }
            }
            stamp(&mut item_val["metadata"]);
            let mt = item_val
                .get("memory_type")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if mt == "semantic" {
                if let Some(id) = item_val.get("id").and_then(|v| v.as_str()) {
                    semantic_ids.push(id.to_string());
                }
            }
            let item = StoreItem::from_value(&item_val, None)?;
            let replaced = if mt == "episodic" && ongoing == Some(item.id.as_str()) {
                replace_episodic_in_tx(c, tenant_id, &item)?
            } else {
                None
            };
            let stored = match replaced {
                Some(row) => row,
                None => upsert_item_in_tx(c, tenant_id, &item)?,
            };
            out.items.push(stored);
        }

        // Derive semantic verbalizations from triples if not already supplied
        if semantic_ids.is_empty() && !triples.is_empty() {
            let scope = Scope { tenant_id, principal_id: principal, session_id: session };
            lock_facts(c, scope)?;
            // Only facts that are not stored yet get an item, nodes and an edge.
            let mut fresh = Vec::new();
            for t in triples {
                let known = find_fact(c, scope, &t, turn)?;
                let replaced = close_replaced(c, scope, &t, turn)?;
                let id = match (known, &replaced) {
                    (Known::Valid(id), _) => id,
                    (Known::Closed, None) => continue,
                    _ => {
                        let mut meta = t.get("metadata").filter(|m| m.is_object()).cloned().unwrap_or_else(|| json!({}));
                        meta["from_triple"] = json!(true);
                        meta["fact"] = fact_parts(&t);
                        stamp(&mut meta);
                        let item = StoreItem::from_value(
                            &json!({
                                "id": Uuid::now_v7().to_string(),
                                "memory_type": "semantic",
                                "content": verbalization(&t),
                                "session_id": input.session_id,
                                "principal_id": principal,
                                "metadata": meta,
                            }),
                            None,
                        )?;
                        out.items.push(upsert_item_in_tx(c, tenant_id, &item)?);
                        semantic_ids.push(item.id.clone());
                        fresh.push(t);
                        item.id
                    }
                };
                if let Some(old) = replaced {
                    link_replaced(c, tenant_id, &id, &old)?;
                }
            }
            triples = fresh;
        }

        // 2) graph from triples
        let mut extraction = triples_to_extraction(&triples, &semantic_ids);
        for e in &mut extraction.edges {
            stamp(&mut e.props);
        }
        if !extraction.entities.is_empty() || !extraction.edges.is_empty() {
            let g = write_graph_in_tx(c, tenant_id, &extraction)?;
            out.graph = g;
        } else {
            out.graph = json!({"nodes": [], "edges": [], "status": "empty"});
        }

        // 3) topic cursor last (after episodic id known)
        if let Some(mut topic) = input.topic.clone() {
            if topic.episodic_item_id.is_none() {
                for it in &out.items {
                    if it.get("memory_type").and_then(|v| v.as_str()) == Some("episodic") {
                        if let Some(id) = it.get("id").and_then(|v| v.as_str()) {
                            topic.episodic_item_id = Some(id.to_string());
                            break;
                        }
                    }
                }
            }
            topic.topic_title = free_title(c, tenant_id, &topic)?;
            let row = upsert_topic_summary(c, tenant_id, &topic)?;
            out.topic = Some(row);

            // 4) Chat History catalog upsert (title/summary from topic)
            if let Some(sid) = session {
                let principal = principal.unwrap_or(NO_OWNER);
                let agent = input
                    .agent_name
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("agent");
                let version = input
                    .agent_version
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("0.0.0");
                let _ = upsert_chat_session_pg(
                    c,
                    UpsertChatSessionPg {
                        tenant_id,
                        session_id: sid,
                        principal_id: principal,
                        agent_name: agent,
                        agent_version: version,
                        title: &topic.topic_title,
                        summary: &topic.summary_text,
                    },
                )?;
            }
        }

        // 5) verbatim chat text (owner-scoped; needs session + principal)
        if let (Some(sid), Some(p)) = (session, principal) {
            if !input.messages.is_empty() {
                let generated;
                let turn = match input.turn_id.as_deref().filter(|t| !t.trim().is_empty()) {
                    Some(t) => t,
                    None => {
                        generated = format!("turn:{}", Uuid::now_v7());
                        generated.as_str()
                    }
                };
                insert_chat_messages_pg(c, tenant_id, sid, p, turn, &input.messages)?;
            }
        }

        Ok(out)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::RecordingClient;

    #[test]
    fn persist_items_and_graph_one_tx() {
        let mut client = RecordingClient::default();
        let topic = TopicSummaryRow {
            topic_id: "11111111-1111-1111-1111-111111111111".into(),
            session_id: "sess-1".into(),
            topic_title: "Travel".into(),
            summary_text: "User plans Tokyo trip".into(),
            turn_count: 1,
            last_processed_turn_id: Some("turn-1".into()),
            episodic_item_id: None,
        };
        let input = PersistCaptureInput {
            topic: Some(topic),
            items: vec![
                json!({
                    "id": "22222222-2222-2222-2222-222222222222",
                    "memory_type": "short_term",
                    "content": "Travel: User plans Tokyo trip",
                    "session_id": "sess-1",
                    "metadata": {"topic_id": "11111111-1111-1111-1111-111111111111"}
                }),
                json!({
                    "id": "33333333-3333-3333-3333-333333333333",
                    "memory_type": "episodic",
                    "content": "User plans Tokyo trip",
                    "session_id": "sess-1",
                    "metadata": {"topic_id": "11111111-1111-1111-1111-111111111111"}
                }),
            ],
            triples: vec![json!({
                "subject": "User",
                "subject_type": "Person",
                "predicate": "plans",
                "object": "Tokyo",
                "object_type": "Place",
                "metadata": {"topic_id": "11111111-1111-1111-1111-111111111111"}
            })],
            session_id: Some("sess-1".into()),
            principal_id: Some("user-1".into()),
            agent_name: Some("demo".into()),
            agent_version: Some("1.0.0".into()),
            turn_id: Some("turn:r1".into()),
            ..Default::default()
        };
        let out = persist_capture_result(&mut client, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", &input)
            .expect("persist");
        assert!(out.topic.is_some());
        assert!(out.items.len() >= 2);
        // compliance.erase tells old rows from new ones by the turn (memory_source_time).
        for table in ["memory_items", "memory_edges"] {
            let insert = format!("INSERT INTO {table} ");
            let rows: Vec<_> = client.calls.iter().filter(|(sql, _)| sql.contains(&insert)).collect();
            assert!(!rows.is_empty(), "{table}");
            for (_, params) in rows {
                assert!(params.iter().any(|p| p["turn_id"] == "turn:r1"), "{table}: {params:?}");
            }
        }
        assert!(client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("INSERT INTO memory_topic_summaries")));
        assert!(client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("INSERT INTO memory_items")));
        assert!(client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("INSERT INTO memory_chat_sessions")));
        assert!(client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("INSERT INTO memory_nodes")));
        assert!(client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("BEGIN")));
        assert!(client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("COMMIT")));
        let audits: Vec<_> = client
            .calls
            .iter()
            .filter(|(sql, _)| sql.contains("INSERT INTO memory_audit"))
            .collect();
        assert!(!audits.is_empty(), "persist writes must leave memory_audit rows");
        for (_, params) in &audits {
            let blob = serde_json::to_string(params).unwrap();
            assert!(!blob.contains("User plans Tokyo trip"), "{blob}");
            assert!(!blob.contains("Travel: User plans Tokyo trip"), "{blob}");
        }
        let actions: Vec<&str> = audits
            .iter()
            .filter_map(|(_, p)| p.get(1).and_then(|v| v.as_str()))
            .collect();
        assert!(actions.contains(&"store"));
        assert!(actions.contains(&"graph"));
        assert!(actions.contains(&"topic"));
        assert!(actions.contains(&"chat"));
    }

    #[test]
    fn persist_stamps_principal_on_every_item() {
        let mut client = RecordingClient::default();
        let input = PersistCaptureInput {
            items: vec![
                json!({"memory_type": "short_term", "content": "a", "session_id": "s"}),
                json!({"memory_type": "episodic", "content": "b", "session_id": "s",
                       "principal_id": "explicit"}),
            ],
            triples: vec![json!({"subject": "User", "predicate": "likes", "object": "Ramen"})],
            session_id: Some("s".into()),
            principal_id: Some("user-1".into()),
            ..Default::default()
        };
        persist_capture_result(&mut client, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", &input)
            .expect("persist");
        let principals: Vec<Value> = client
            .calls
            .iter()
            .filter(|(sql, _)| sql.contains("INSERT INTO memory_items"))
            .map(|(_, p)| p[6].clone())
            .collect();
        // short_term + episodic + derived semantic
        assert_eq!(
            principals,
            vec![json!("user-1"), json!("explicit"), json!("user-1")]
        );
    }

    #[test]
    fn persist_stores_turn_messages_for_owner() {
        let mut client = RecordingClient::default();
        let input = PersistCaptureInput {
            session_id: Some("s".into()),
            principal_id: Some("user-1".into()),
            turn_id: Some("turn:r1".into()),
            messages: vec![
                ChatTurnMessage { role: "user".into(), content: "서울 날씨".into(), parts: vec![] },
                ChatTurnMessage { role: "assistant".into(), content: "맑아요".into(), parts: vec![] },
            ],
            ..Default::default()
        };
        persist_capture_result(&mut client, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", &input)
            .expect("persist");
        let rows: Vec<&Vec<Value>> = client
            .calls
            .iter()
            .filter(|(sql, _)| sql.contains("INSERT INTO memory_chat_messages"))
            .map(|(_, p)| p)
            .collect();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0][1], json!("s"));
        assert_eq!(rows[0][2], json!("user-1"));
        assert_eq!(rows[1][6], json!("맑아요"));
        // inside the tenant TX
        let commit = client.calls.iter().rposition(|(s, _)| s.contains("COMMIT")).unwrap();
        let last_msg = client
            .calls
            .iter()
            .rposition(|(s, _)| s.contains("INSERT INTO memory_chat_messages"))
            .unwrap();
        assert!(last_msg < commit);
    }

    #[test]
    fn persist_skips_messages_without_principal() {
        let mut client = RecordingClient::default();
        let input = PersistCaptureInput {
            session_id: Some("s".into()),
            turn_id: Some("turn:r1".into()),
            messages: vec![ChatTurnMessage { role: "user".into(), content: "q".into(), parts: vec![] }],
            ..Default::default()
        };
        persist_capture_result(&mut client, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", &input)
            .expect("persist");
        assert!(!client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("INSERT INTO memory_chat_messages")));
    }

    #[test]
    fn persist_rejects_empty_tenant() {
        let mut client = RecordingClient::default();
        let err = persist_capture_result(&mut client, "", &PersistCaptureInput::default())
            .unwrap_err();
        assert_eq!(err, StoreError::TenantIdRequired);
    }
}
