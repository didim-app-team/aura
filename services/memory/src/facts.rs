//! Facts of a user (`semantic` items made from triples): the same fact is one row, a changed fact
//! closes the old one. Criteria: deploy/docs/memory-capture-topic-ltm.md «사실 합치기 · 교체».

use crate::graph::expire_fact_edge;
use crate::store::{PgClient, StoreError};
use crate::summarizer::PARTICLES;
use serde_json::{json, Value};

/// How many known facts the LLM sees.
const KNOWN_FACTS_MAX: i64 = 40;

/// Facts are compared without regard to case and spacing.
fn key(expr: &str) -> String {
    format!(r"lower(regexp_replace(btrim({expr}), '\s+', ' ', 'g'))")
}

/// Whose facts: `$1` tenant, `$2` user. Without a user only those of the conversation `$3`.
const SCOPE: &str = "i.tenant_id = $1::uuid AND i.memory_type = 'semantic' \
AND (($2::text IS NOT NULL AND i.principal_id = $2) OR ($2::text IS NULL AND i.principal_id IS NULL AND i.session_id = $3))";

#[derive(Clone, Copy)]
pub struct Scope<'a> {
    pub tenant_id: &'a str,
    pub principal_id: Option<&'a str>,
    pub session_id: Option<&'a str>,
}

impl Scope<'_> {
    fn params(&self) -> Vec<Value> {
        vec![json!(self.tenant_id), json!(self.principal_id), json!(self.session_id)]
    }
}

/// `subject predicate object`, the text of the item.
pub fn verbalization(triple: &Value) -> String {
    let get = |k: &str, none: &'static str| triple.get(k).and_then(Value::as_str).unwrap_or(none).to_string();
    format!("{} {} {}", get("subject", ""), get("predicate", "relates_to"), get("object", ""))
}

/// Valid facts for the prompt, as `{id, fact}`: first those that share a word with the question.
/// Rows of older versions without `fact`, and those whose relation is a mere particle, are left out:
/// the model would cut new facts at the same wrong place. So are those that a waiting compliance.erase is
/// going to take: said again, they are new.
pub fn known_facts<C: PgClient>(c: &mut C, scope: Scope, question: &str, turn: Option<&str>) -> Result<Vec<Value>, StoreError> {
    let sql = format!(
        "SELECT id::text AS id, fact FROM (\
           SELECT DISTINCT ON ({key}) i.id, i.metadata -> 'fact' AS fact, i.created_at, \
             COALESCE(i.content_tsv @@ to_tsquery('simple', $4), false) AS near \
           FROM memory_items i WHERE {SCOPE} AND i.valid_until IS NULL AND i.content NOT LIKE 'Session notes %' \
             AND i.metadata #>> '{{fact,predicate}}' <> '' AND NOT $5::jsonb ? (i.metadata #>> '{{fact,predicate}}') \
             AND memory_same_erase_side(COALESCE($2, ''), i.metadata ->> 'turn_id', i.created_at, $6) \
           ORDER BY {key}, i.created_at DESC) f \
         ORDER BY near DESC, created_at DESC LIMIT {KNOWN_FACTS_MAX}",
        key = key("i.content")
    );
    let mut params = scope.params();
    params.extend([json!(crate::recall::build_tsquery(question)), json!(PARTICLES), json!(turn)]);
    c.query(&sql, &params)
}

/// The writer of this user's facts waits for the other ones (until COMMIT).
pub fn lock_facts<C: PgClient>(c: &mut C, scope: Scope) -> Result<(), StoreError> {
    let who = scope.principal_id.map(|p| format!("user:{p}"));
    let who = who.or(scope.session_id.map(|s| format!("session:{s}"))).unwrap_or_default();
    c.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('memory_facts:' || $1 || ':' || $2, 0))",
        &[json!(scope.tenant_id), json!(who)],
    )?;
    Ok(())
}

pub enum Known {
    New,
    /// Stored and valid.
    Valid(String),
    /// Closed before; only its text comes back, e.g. from the summary of the topic.
    Closed,
}

/// Looks the fact up, and notes its parts on rows of older versions. Parts already noted stay: the edge
/// was stored with them. While a compliance.erase waits, a fact from the other side of the approval is
/// not this one: it is going to be erased.
/// `updated_at` stays, so the text is not embedded again.
pub fn find_fact<C: PgClient>(c: &mut C, scope: Scope, triple: &Value, turn: Option<&str>) -> Result<Known, StoreError> {
    let sql = format!(
        "UPDATE memory_items i SET metadata = jsonb_build_object('fact', $5::jsonb) || i.metadata \
         WHERE {SCOPE} AND {} = {} \
           AND memory_same_erase_side(COALESCE($2, ''), i.metadata ->> 'turn_id', i.created_at, $6) \
         RETURNING i.id::text AS id, i.valid_until IS NULL AS valid",
        key("i.content"),
        key("$4::text")
    );
    let mut params = scope.params();
    params.extend([json!(verbalization(triple)), fact_parts(triple), json!(turn)]);
    let rows = c.query(&sql, &params)?;
    for row in &rows {
        if let Some(id) = row["id"].as_str() {
            crate::audit::record(
                c,
                Some(id),
                "store",
                json!({ "op": "fact_meta", "memory_type": "semantic" }),
            )?;
        }
    }
    let valid = rows.iter().find(|r| r["valid"] == true).and_then(|r| r["id"].as_str());
    Ok(match valid {
        Some(id) => Known::Valid(id.to_string()),
        None if rows.is_empty() => Known::New,
        None => Known::Closed,
    })
}

/// `metadata.fact` of an item. With the type, a change continues at the same node of the graph.
pub fn fact_parts(triple: &Value) -> Value {
    let part = |k: &str| triple[k].clone();
    json!({"subject": part("subject"), "subject_type": part("subject_type"), "predicate": part("predicate"), "object": part("object")})
}

/// Closes the facts that `triple.replaces` names, with all their copies and edges, where that is
/// certain: same user, subject and relation, another object, said before this turn.
/// Returns one of the closed ids.
pub fn close_replaced<C: PgClient>(
    c: &mut C,
    scope: Scope,
    triple: &Value,
    turn: Option<&str>,
) -> Result<Option<String>, StoreError> {
    let Some(ids) = triple.get("replaces").filter(|r| r.as_array().is_some_and(|a| !a.is_empty())) else {
        return Ok(None);
    };
    let sql = format!(
        "UPDATE memory_items i SET valid_until = now(), updated_at = now() \
         WHERE {SCOPE} AND i.valid_until IS NULL \
           AND {} = {} AND {} = {} AND {} <> {} \
           AND {} IN (SELECT {} FROM memory_items o WHERE o.tenant_id = $1::uuid AND o.memory_type = 'semantic' \
             AND o.id::text IN (SELECT jsonb_array_elements_text($7::jsonb))) \
           AND memory_source_time(i.metadata ->> 'turn_id', i.created_at) < memory_source_time($8, now()) \
         RETURNING i.id::text AS id, i.session_id, i.metadata -> 'fact' AS fact",
        key("i.metadata #>> '{fact,subject}'"),
        key("$4::text"),
        key("i.metadata #>> '{fact,predicate}'"),
        key("$5::text"),
        key("i.metadata #>> '{fact,object}'"),
        key("$6::text"),
        key("i.content"),
        key("o.content"),
    );
    let mut params = scope.params();
    params.extend([triple["subject"].clone(), triple["predicate"].clone(), triple["object"].clone(), ids.clone(), json!(turn)]);
    let closed = c.query(&sql, &params)?;
    for row in &closed {
        if let Some(id) = row["id"].as_str() {
            crate::audit::record(
                c,
                Some(id),
                "store",
                json!({ "op": "close", "memory_type": "semantic" }),
            )?;
        }
        expire_fact_edge(c, scope.tenant_id, &row["session_id"], &row["fact"])?;
    }
    Ok(closed.first().and_then(|r| r["id"].as_str()).map(str::to_string))
}

/// Notes on the valid fact which one it took the place of.
pub fn link_replaced<C: PgClient>(c: &mut C, tenant_id: &str, id: &str, old: &str) -> Result<(), StoreError> {
    c.query(
        "UPDATE memory_items SET supersedes_id = $3::uuid \
         WHERE tenant_id = $1::uuid AND id = $2::uuid AND memory_type = 'semantic' RETURNING id",
        &[json!(tenant_id), json!(id), json!(old)],
    )?;
    crate::audit::record(
        c,
        Some(id),
        "store",
        json!({ "op": "supersede", "memory_type": "semantic", "supersedes_id": old }),
    )?;
    Ok(())
}

/// Did the user name the new object in this very turn? The answer and the summary do not count.
pub fn said_by_user(triple: &Value, question: &str) -> bool {
    let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let object = flat(triple.get("object").and_then(Value::as_str).unwrap_or(""));
    !object.is_empty() && flat(question).contains(&object)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_users_words_count() {
        let t = json!({"subject": "사용자", "predicate": "거주지", "object": "New  York"});
        assert!(said_by_user(&t, "나 new york으로 이사했어"));
        assert!(!said_by_user(&t, "이사했어"));
        assert!(!said_by_user(&json!({"object": " "}), "이사했어"));
    }
}
