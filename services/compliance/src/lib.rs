//! compliance.erase — destroy the personal data of one user or one tenant (deploy/docs/compliance-erase.md).
//!
//! Authority is an approved row in `compliance_requests`; a NATS message only wakes the worker up.
//! Every step can be repeated. Two passes: at approval, and again after `settle_minutes` for work
//! that was in flight. The verdict comes from counting what is left, never from "no error happened".
//! Accounts, agents and MCP assets are not touched (offboarding); they are counted as left.

pub mod events;
pub mod streams;

use aura_memory::job_runs;
use aura_memory::object_gc::{live_refs, ObjectStore, LOCK_KEYS_SQL};
use aura_memory::store::{with_tenant_tx, PgClient, StoreError};
use aura_s3::S3Error;
use chrono::{DateTime, Utc};
use events::{EventStore, Subject, Verdict};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};

pub const JOB: &str = "compliance.erase";
pub const DONE_SUBJECT: &str = "aura.events.compliance.erase.done";
/// Finished, but personal data is left. Never treat this as erased.
pub const PARTIAL_SUBJECT: &str = "aura.events.compliance.erase.partial";
pub const ERROR_SUBJECT: &str = "aura.events.compliance.erase.error";
/// Longer than the clock window in which an already issued upload URL still works (15 min).
pub const SETTLE_MINUTES: i64 = 20;
const MAX_ATTEMPTS: i64 = 8;
const BATCH: usize = 200;

#[derive(Debug, thiserror::Error)]
pub enum EraseError {
    #[error("{0}")]
    Pg(#[from] StoreError),
    #[error("{0}")]
    S3(#[from] S3Error),
    #[error("events:{0}")]
    Events(String),
    #[error("{0}")]
    State(&'static str),
}
type Result<T> = std::result::Result<T, EraseError>;

#[derive(Debug, Clone)]
pub struct Request {
    pub id: String,
    pub tenant: String,
    /// `None` = whole tenant.
    pub principal: Option<String>,
    /// Approval time: later data belongs to the user's continued use and stays.
    pub cutoff: String,
    pub pass: i64,
    pub report: Value,
    envelope: Value,
}

impl Request {
    /// SQL side: `NULLIF($n, '')`.
    fn who(&self) -> Value {
        json!(self.principal.as_deref().unwrap_or(""))
    }
    fn refs_prefix(&self) -> String {
        format!("tenants/{}/refs/", self.tenant)
    }
}

const SESSIONS_SQL: &str = "\
SELECT session_id FROM compliance_erase_sessions(NULLIF($1, ''), $2::timestamptz) \
WHERE NOT shared ORDER BY 1 LIMIT 200";
const SESSIONS_AGAIN_SQL: &str = "\
SELECT session_id FROM compliance_erase_sessions(NULLIF($1, ''), $2::timestamptz) \
WHERE NOT shared AND session_id IN (SELECT jsonb_array_elements_text($3::jsonb))";
const LOCK_SESSIONS_SQL: &str = "\
SELECT pg_advisory_xact_lock(memory_session_lock_id($1::uuid, s.id)) FROM (\
SELECT jsonb_array_elements_text($2::jsonb) AS id ORDER BY 1) s";
const FENCE_SQL: &str = "\
INSERT INTO memory_erased_sessions (tenant_id, session_id, request_id) \
SELECT $1::uuid, jsonb_array_elements_text($2::jsonb), $3::uuid ON CONFLICT DO NOTHING";
const CLAIM_FILES_SQL: &str = "\
INSERT INTO memory_object_deletions \
(tenant_id, object_key, state, etag, last_modified, claimed_at, reason) \
SELECT $1::uuid, jsonb_array_elements_text($2::jsonb), 'pending', '', now(), now(), $3 \
ON CONFLICT (tenant_id, object_key) DO UPDATE SET state = 'pending', reason = EXCLUDED.reason, deleted_at = NULL";

const IN_1: &str = "IN (SELECT jsonb_array_elements_text($1::jsonb))";

fn texts(rows: &[Value], col: &str) -> Vec<String> {
    rows.iter()
        .filter_map(|r| r.get(col).and_then(Value::as_str).map(str::to_string))
        .collect()
}

#[derive(Debug, Default)]
struct Tally {
    deleted: BTreeMap<&'static str, usize>,
}
impl Tally {
    fn add(&mut self, what: &'static str, n: usize) {
        if n > 0 {
            *self.deleted.entry(what).or_default() += n;
        }
    }
}

/// Follow-up rows of deleted items and edges, then their files. Same transaction as the deletes.
fn erase_dependents<C: PgClient>(
    c: &mut C,
    req: &Request,
    items: &[Value],
    edges: &[Value],
    mut files: Vec<String>,
    t: &mut Tally,
) -> std::result::Result<(), StoreError> {
    let ids = json!(texts(items, "id"));
    t.add("memory_items", items.len());
    t.add("graph_edges", edges.len());
    let n = c.query(&format!("DELETE FROM memory_embeddings WHERE item_id::text {IN_1} RETURNING 1 AS n"), std::slice::from_ref(&ids))?;
    t.add("embeddings", n.len());
    let audit = c.query(
        &format!("DELETE FROM memory_audit WHERE item_id::text {IN_1} RETURNING detail #>> '{{content_ref,key}}' AS file"),
        std::slice::from_ref(&ids),
    )?;
    t.add("memory_audit", audit.len());
    // A node may also belong to other people's memories: only drop it once nothing points to it.
    let mut ends = texts(edges, "source");
    ends.extend(texts(edges, "target"));
    let nodes = c.query(
        "DELETE FROM memory_nodes n WHERE \
         (n.id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) \
          OR n.item_id::text IN (SELECT jsonb_array_elements_text($2::jsonb))) \
         AND (n.item_id IS NULL OR n.item_id::text IN (SELECT jsonb_array_elements_text($2::jsonb))) \
         AND NOT EXISTS (SELECT 1 FROM memory_edges e WHERE e.source_node_id = n.id OR e.target_node_id = n.id) \
         RETURNING 1 AS n",
        &[json!(ends), ids.clone()],
    )?;
    t.add("graph_nodes", nodes.len());
    c.query(&format!("UPDATE memory_nodes SET item_id = NULL WHERE item_id::text {IN_1}"), &[ids])?;

    files.extend(texts(items, "file"));
    files.extend(texts(&audit, "file"));
    // No key service to destroy the key in, so this can only be reported.
    let encrypted = items.iter().filter(|r| r["encrypted"] == true).count();
    if encrypted > 0 {
        c.query(
            "UPDATE compliance_requests SET encrypted_refs = encrypted_refs + $2::bigint::int WHERE request_id = $1::uuid",
            &[json!(req.id), json!(encrypted)],
        )?;
    }
    claim_files(c, req, files).map(|_| ())
}

/// Mark files for deletion unless a row still uses them. Returns the marked keys.
/// Used ones are remembered in the same transaction: the row that named them is being deleted, and a
/// worker that dies here must not forget them (`recheck_shared`).
fn claim_files<C: PgClient>(
    c: &mut C,
    req: &Request,
    mut keys: Vec<String>,
) -> std::result::Result<Vec<String>, StoreError> {
    let prefix = req.refs_prefix();
    keys.retain(|k| k.starts_with(&prefix));
    keys.sort();
    keys.dedup();
    if keys.is_empty() {
        return Ok(keys);
    }
    c.query(LOCK_KEYS_SQL, &[json!(keys)])?;
    let live: HashSet<String> = live_refs(c, &req.tenant, &keys)?;
    if !live.is_empty() {
        c.query(
            "UPDATE compliance_requests SET shared_keys = shared_keys || $2::jsonb WHERE request_id = $1::uuid",
            &[json!(req.id), json!(live)],
        )?;
    }
    keys.retain(|k| !live.contains(k));
    if !keys.is_empty() {
        c.query(CLAIM_FILES_SQL, &[json!(req.tenant), json!(keys), json!(req.id)])?;
    }
    Ok(keys)
}

const ITEM_COLS: &str = "id::text AS id, metadata #>> '{content_ref,key}' AS file, \
(metadata #> '{content_ref,enc}') IS NOT NULL AS encrypted";

/// One batch of conversations; `false` when none is left.
fn erase_sessions<C: PgClient>(pg: &mut C, req: &Request, t: &mut Tally) -> Result<bool> {
    let (who, cutoff) = (req.who(), json!(req.cutoff));
    Ok(with_tenant_tx(pg, &req.tenant, |c| {
        c.query("SET LOCAL lock_timeout = '5s'", &[])?;
        let found = texts(&c.query(SESSIONS_SQL, &[who.clone(), cutoff.clone()])?, "session_id");
        if found.is_empty() {
            return Ok(false);
        }
        c.query(LOCK_SESSIONS_SQL, &[json!(req.tenant), json!(found)])?;
        // Someone may have joined, or a capture may have finished, while we waited.
        let s = json!(texts(
            &c.query(SESSIONS_AGAIN_SQL, &[who, cutoff, json!(found)])?,
            "session_id"
        ));
        c.query(FENCE_SQL, &[json!(req.tenant), s.clone(), json!(req.id)])?;
        t.add("sessions", s.as_array().map_or(0, Vec::len));
        let p = std::slice::from_ref(&s);
        let items = c.query(&format!("DELETE FROM memory_items WHERE session_id {IN_1} RETURNING {ITEM_COLS}"), p)?;
        let edges = c.query(
            &format!("DELETE FROM memory_edges WHERE props ->> 'session_id' {IN_1} \
                      RETURNING source_node_id::text AS source, target_node_id::text AS target"),
            p,
        )?;
        let ckpt = c.query(
            &format!("DELETE FROM agent_checkpoints WHERE session_id {IN_1} \
                      RETURNING regexp_replace(content_ref, '^s3://[^/]+/', '') AS file"),
            p,
        )?;
        t.add("checkpoints", ckpt.len());
        for (what, table) in [
            ("topic_summaries", "memory_topic_summaries"),
            ("chat_messages", "memory_chat_messages"),
            ("chat_sessions", "memory_chat_sessions"),
            ("feedback", "control_chat_feedback"),
        ] {
            let n = c.query(&format!("DELETE FROM {table} WHERE session_id {IN_1} RETURNING 1 AS n"), p)?;
            t.add(what, n.len());
        }
        erase_dependents(c, req, &items, &edges, texts(&ckpt, "file"), t)?;
        Ok(true)
    })?)
}

/// The subject's rows outside those conversations (no session, or a conversation shared with others).
fn erase_leftovers<C: PgClient>(pg: &mut C, req: &Request, t: &mut Tally) -> Result<bool> {
    let p = [req.who(), json!(req.cutoff)];
    let mine = "($1 = '' OR principal_id = $1) AND created_at < $2::timestamptz";
    Ok(with_tenant_tx(pg, &req.tenant, |c| {
        c.query("SET LOCAL lock_timeout = '5s'", &[])?;
        let del = |c: &mut C, table: &str, returning: &str| {
            c.query(
                &format!("DELETE FROM {table} WHERE id IN (SELECT id FROM {table} WHERE {mine} LIMIT 1000) RETURNING {returning}"),
                &p,
            )
        };
        let items = del(c, "memory_items", ITEM_COLS)?;
        let ckpt = del(c, "agent_checkpoints", "regexp_replace(content_ref, '^s3://[^/]+/', '') AS file")?;
        t.add("checkpoints", ckpt.len());
        let mut n = items.len() + ckpt.len();
        for (what, table) in [
            ("chat_messages", "memory_chat_messages"),
            ("feedback", "control_chat_feedback"),
            ("favorites", "control_favorites"),
        ] {
            let k = del(c, table, "1 AS n")?.len();
            t.add(what, k);
            n += k;
        }
        erase_dependents(c, req, &items, &[], texts(&ckpt, "file"), t)?;
        if req.principal.is_none() && n == 0 {
            erase_unattributed(c, &p[1], t)?;
        }
        Ok(n > 0)
    })?)
}

/// Whole tenant: rows that name neither a user nor a conversation nor an existing memory.
fn erase_unattributed<C: PgClient>(c: &mut C, cutoff: &Value, t: &mut Tally) -> std::result::Result<(), StoreError> {
    for (what, sql) in [
        ("graph_edges", "DELETE FROM memory_edges WHERE created_at < $1::timestamptz RETURNING 1 AS n"),
        (
            "graph_nodes",
            "DELETE FROM memory_nodes n WHERE n.created_at < $1::timestamptz AND n.item_id IS NULL AND NOT EXISTS \
             (SELECT 1 FROM memory_edges e WHERE e.source_node_id = n.id OR e.target_node_id = n.id) RETURNING 1 AS n",
        ),
        (
            "embeddings",
            "DELETE FROM memory_embeddings v WHERE v.created_at < $1::timestamptz \
             AND NOT EXISTS (SELECT 1 FROM memory_items i WHERE i.id = v.item_id) RETURNING 1 AS n",
        ),
        (
            "memory_audit",
            "DELETE FROM memory_audit a WHERE a.created_at < $1::timestamptz \
             AND NOT EXISTS (SELECT 1 FROM memory_items i WHERE i.id = a.item_id) RETURNING 1 AS n",
        ),
    ] {
        let n = c.query(sql, std::slice::from_ref(cutoff))?.len();
        t.add(what, n);
    }
    Ok(())
}

/// Files that were in use when a row naming them was erased. Often the other user was just a later
/// batch of the same request, so try again now that all rows are gone; the rest stays on the list.
fn recheck_shared<C: PgClient>(pg: &mut C, req: &Request) -> Result<()> {
    let rows = with_tenant_tx(pg, &req.tenant, |c| {
        c.query(
            "SELECT DISTINCT jsonb_array_elements_text(shared_keys) AS k FROM compliance_requests WHERE request_id = $1::uuid",
            &[json!(req.id)],
        )
    })?;
    for keys in texts(&rows, "k").chunks(BATCH) {
        with_tenant_tx(pg, &req.tenant, |c| {
            c.query("SET LOCAL lock_timeout = '5s'", &[])?;
            let gone = claim_files(c, req, keys.to_vec())?;
            c.query(
                "UPDATE compliance_requests SET shared_keys = (SELECT COALESCE(jsonb_agg(DISTINCT k), '[]') \
                 FROM jsonb_array_elements_text(shared_keys) k \
                 WHERE k NOT IN (SELECT jsonb_array_elements_text($2::jsonb))) WHERE request_id = $1::uuid",
                &[json!(req.id), json!(gone)],
            )
        })?;
    }
    Ok(())
}

/// Uploads of the subject. The owner row goes together with the file's deletion mark.
fn erase_attachments<C: PgClient>(pg: &mut C, req: &Request, t: &mut Tally) -> Result<()> {
    let mut after = String::new();
    loop {
        let (more, last) = with_tenant_tx(pg, &req.tenant, |c| {
            c.query("SET LOCAL lock_timeout = '5s'", &[])?;
            let keys = texts(
                &c.query(
                    "SELECT object_key FROM control_attachments WHERE ($1 = '' OR principal_id = $1) \
                     AND created_at < $2::timestamptz AND object_key > $3 ORDER BY object_key LIMIT 200",
                    &[req.who(), json!(req.cutoff), json!(after)],
                )?,
                "object_key",
            );
            let (more, last) = (keys.len() == BATCH, keys.last().cloned().unwrap_or_default());
            let gone = claim_files(c, req, keys)?;
            let n = c.query(
                &format!("DELETE FROM control_attachments WHERE object_key {IN_1} RETURNING 1 AS n"),
                &[json!(gone)],
            )?;
            t.add("attachments", n.len());
            Ok((more, last))
        })?;
        if !more {
            return Ok(());
        }
        after = last;
    }
}

/// Whole tenant: every remaining `refs/` object, recorded or not.
fn claim_tenant_files<C: PgClient, S: ObjectStore>(pg: &mut C, s3: &S, req: &Request) -> Result<()> {
    each_file(s3, req, |keys| {
        with_tenant_tx(pg, &req.tenant, |c| claim_files(c, req, keys).map(|_| ()))?;
        Ok(())
    })
}

/// Pages of `refs/` keys written before the cutoff.
fn each_file<S: ObjectStore>(s3: &S, req: &Request, mut f: impl FnMut(Vec<String>) -> Result<()>) -> Result<()> {
    let cutoff = DateTime::parse_from_rfc3339(&req.cutoff)
        .map_err(|_| EraseError::State("cutoff_invalid"))?
        .with_timezone(&Utc);
    let mut token = None;
    loop {
        let page = s3.list(&req.refs_prefix(), None, token.as_deref())?;
        f(page.objects.into_iter().filter(|o| o.last_modified < cutoff).map(|o| o.key).collect())?;
        token = page.next;
        if token.is_none() {
            return Ok(());
        }
    }
}

/// Delete every file this request marked — also ones already marked `deleted`, because an upload URL
/// issued before the approval can still have been used after the first pass.
fn delete_files<C: PgClient, S: ObjectStore>(pg: &mut C, s3: &S, req: &Request, t: &mut Tally) -> Result<()> {
    let (mut after, mut failure) = (String::new(), None);
    loop {
        let keys = with_tenant_tx(pg, &req.tenant, |c| {
            c.query(
                "SELECT object_key FROM memory_object_deletions WHERE reason = $1 AND object_key > $2 \
                 ORDER BY object_key LIMIT 200",
                &[json!(req.id), json!(after)],
            )
        })?;
        let keys = texts(&keys, "object_key");
        let Some(last) = keys.last().cloned() else { break };
        let mut gone = Vec::new();
        for k in &keys {
            match delete_now(s3, k) {
                Ok(existed) => {
                    t.add("files", usize::from(existed));
                    gone.push(k);
                }
                Err(e) => failure = Some(e),
            }
        }
        with_tenant_tx(pg, &req.tenant, |c| {
            c.query(
                &format!("UPDATE memory_object_deletions SET state = 'deleted', deleted_at = COALESCE(deleted_at, now()) WHERE object_key {IN_1}"),
                &[json!(gone)],
            )
        })?;
        after = last;
    }
    failure.map_or(Ok(()), |e| Err(e.into()))
}

/// Unlike GC, a replaced object is deleted as well: re-read the ETag and try again.
fn delete_now<S: ObjectStore>(s3: &S, key: &str) -> std::result::Result<bool, S3Error> {
    let mut existed = false;
    for _ in 0..3 {
        let Some(o) = s3.head(key)? else { return Ok(existed) };
        existed = true;
        match s3.delete_if_match(key, &o.etag) {
            Ok(()) | Err(S3Error::Status(412)) => {}
            Err(e) => return Err(e),
        }
    }
    match s3.head(key)? {
        None => Ok(existed),
        Some(_) => Err(S3Error::Response("object_keeps_reappearing".into())),
    }
}

fn erase_events<C: PgClient, E: EventStore>(pg: &mut C, ev: &E, req: &Request, t: &mut Tally) -> Result<usize> {
    let sessions = with_tenant_tx(pg, &req.tenant, |c| {
        c.query("SELECT session_id FROM memory_erased_sessions WHERE request_id = $1::uuid", &[json!(req.id)])
    })?;
    let subject = Subject {
        tenant: req.tenant.clone(),
        principal: req.principal.clone(),
        sessions: texts(&sessions, "session_id").into_iter().collect(),
    };
    let mut unknown = 0;
    let deleted = ev
        .sweep(&mut |topic, body| match subject.judge(topic, body) {
            Verdict::Theirs => true,
            Verdict::Unknown => {
                unknown += 1;
                false
            }
            Verdict::Other => false,
        })
        .map_err(EraseError::Events)?;
    t.add("events", deleted);
    Ok(unknown)
}

fn run_pass<C: PgClient, S: ObjectStore, E: EventStore>(pg: &mut C, s3: &S, ev: &E, req: &Request) -> Result<(Tally, usize)> {
    let mut t = Tally::default();
    while erase_sessions(pg, req, &mut t)? {}
    while erase_leftovers(pg, req, &mut t)? {}
    recheck_shared(pg, req)?;
    erase_attachments(pg, req, &mut t)?;
    if req.principal.is_none() {
        claim_tenant_files(pg, s3, req)?;
    }
    delete_files(pg, s3, req, &mut t)?;
    let unknown = erase_events(pg, ev, req, &mut t)?;
    Ok((t, unknown))
}

/// What personal data is still there: `{category: count}`, zeroes left out.
fn count_left<C: PgClient, S: ObjectStore>(pg: &mut C, s3: &S, req: &Request) -> Result<Map<String, Value>> {
    let rows = with_tenant_tx(pg, &req.tenant, |c| {
        c.query(
            "SELECT compliance_erase_counts(NULLIF($1, ''), $2::timestamptz) AS n, encrypted_refs::bigint AS encrypted, \
             (SELECT count(DISTINCT k) FROM jsonb_array_elements_text(shared_keys) k) AS shared \
             FROM compliance_requests WHERE request_id = $3::uuid",
            &[req.who(), json!(req.cutoff), json!(req.id)],
        )
    })?;
    let row = rows.first().ok_or(EraseError::State("counts_missing"))?;
    let n = &row["n"];
    let mut left = Map::new();
    for group in ["erase", "remain"] {
        for (k, v) in n[group].as_object().ok_or(EraseError::State("counts_missing"))? {
            if v.as_u64().ok_or(EraseError::State("counts_missing"))? > 0 {
                left.insert(k.clone(), v.clone());
            }
        }
    }
    // Files nobody is recorded for, by neither an upload record nor a row that uses them.
    let mut unowned = 0;
    each_file(s3, req, |keys| {
        unowned += with_tenant_tx(pg, &req.tenant, |c| {
            let known = c.query(&format!("SELECT object_key FROM control_attachments WHERE object_key {IN_1}"), &[json!(keys)])?;
            let known: HashSet<String> = texts(&known, "object_key").into_iter().collect();
            let live = live_refs(c, &req.tenant, &keys)?;
            Ok(keys.iter().filter(|k| !known.contains(*k) && !live.contains(*k)).count())
        })?;
        Ok(())
    })?;
    let archive = s3.list(&format!("tenants/{}/archive/", req.tenant), None, None)?.objects.len();
    let number = |k: &str| row[k].as_u64().ok_or(EraseError::State("counts_missing"));
    for (k, v) in [
        ("unowned_files", unowned as u64),
        ("archive_files", archive as u64),
        ("shared_files", number("shared")?),
        ("encrypted_refs", number("encrypted")?),
    ] {
        if v > 0 {
            left.insert(k.into(), json!(v));
        }
    }
    Ok(left)
}

fn load<C: PgClient>(pg: &mut C, tenant: &str, id: &str) -> Result<Request> {
    let rows = with_tenant_tx(pg, tenant, |c| {
        c.query(
            "SELECT scope, principal_id, status, pass, report, approved_at, origin, origin_ref, subject_hash \
             FROM compliance_requests WHERE request_id = $1::uuid",
            &[json!(id)],
        )
    })?;
    let r = rows.first().ok_or(EraseError::State("request_not_found"))?;
    let principal = r["principal_id"].as_str().filter(|p| !p.is_empty()).map(str::to_string);
    let approved = matches!(r["status"].as_str(), Some("approved" | "running"));
    let cutoff = r["approved_at"].as_str().filter(|_| approved);
    // `None` means the whole tenant, so a user request without a user must never get that far.
    if (r["scope"] == "tenant") != principal.is_none() {
        return Err(EraseError::State("request_subject_invalid"));
    }
    Ok(Request {
        id: id.to_string(),
        tenant: tenant.to_string(),
        principal,
        cutoff: cutoff.ok_or(EraseError::State("request_not_approved"))?.to_string(),
        pass: r["pass"].as_i64().unwrap_or(0),
        report: r["report"].clone(),
        envelope: json!({"scope": r["scope"], "origin": r["origin"], "origin_ref": r["origin_ref"], "subject_hash": r["subject_hash"]}),
    })
}

/// End the request and its job run together with the event that announces it.
fn conclude<C: PgClient>(pg: &mut C, run_id: &str, req: &Request, status: &str, report: &Value) -> Result<()> {
    let subject = match status {
        "completed" => DONE_SUBJECT,
        "partial" => PARTIAL_SUBJECT,
        _ => ERROR_SUBJECT,
    };
    let mut payload = req.envelope.clone();
    payload["request_id"] = json!(req.id);
    payload["status"] = json!(status);
    payload["left"] = report.get("left").cloned().unwrap_or(Value::Null);
    payload["error"] = report.get("error").cloned().unwrap_or(Value::Null);
    let event = json!({
        "type": subject.trim_start_matches("aura.events."), "id": run_id, "run_id": run_id,
        "tenant_id": req.tenant, "occurred_at": Utc::now().to_rfc3339(), "payload": payload,
    });
    with_tenant_tx(pg, &req.tenant, |c| {
        // Never-approved plans must not keep naming an erased user.
        c.query(
            "DELETE FROM compliance_requests WHERE status = 'planned' AND ($1 = '' OR principal_id = $1)",
            &[req.who()],
        )?;
        c.query(
            "UPDATE compliance_requests SET status = $2, pass = pass + 1, report = $3::jsonb, \
             finished_at = now(), principal_id = NULL, shared_keys = '[]' WHERE request_id = $1::uuid",
            &[json!(req.id), json!(status), report.clone()],
        )?;
        job_runs::finish(c, run_id, status != "failed", &json!({"status": status}), subject, &event)
    })?;
    Ok(())
}

pub const CLAIM_RUN_SQL: &str = "\
UPDATE job_runs SET state = 'running', attempts = attempts + 1, lease_until = now() + interval '30 minutes', \
started_at = COALESCE(started_at, now()) WHERE run_id = (\
SELECT run_id FROM job_runs WHERE job = 'compliance.erase' \
AND ((state = 'queued' AND not_before <= now()) OR (state = 'running' AND lease_until < now())) \
ORDER BY not_before LIMIT 1 FOR UPDATE SKIP LOCKED) \
RETURNING run_id::text AS run_id, ref, attempts";

const REQUEUE_SQL: &str = "\
UPDATE job_runs SET state = 'queued', lease_until = NULL, attempts = $2::bigint::int, \
not_before = now() + make_interval(mins => $3::bigint::int), report = report || $4::jsonb WHERE run_id = $1::uuid";

/// Process one due request. `Ok(None)` = nothing to do; otherwise what happened to it.
pub fn process_next<C: PgClient, S: ObjectStore, E: EventStore>(
    pg: &mut C,
    s3: &S,
    ev: &E,
    settle_minutes: i64,
) -> Result<Option<String>> {
    let rows = pg.query(CLAIM_RUN_SQL, &[])?;
    let Some(run) = rows.first() else { return Ok(None) };
    let run_id = run["run_id"].as_str().unwrap_or("").to_string();
    let (tenant, id) = (run["ref"]["tenant_id"].as_str().unwrap_or(""), run["ref"]["request_id"].as_str().unwrap_or(""));
    let attempts = run["attempts"].as_i64().unwrap_or(1);
    let req = match load(pg, tenant, id) {
        Ok(r) => r,
        Err(EraseError::State(why)) => {
            // Not an approved request: record it and never retry.
            let body = json!({"type": "compliance.erase.error", "run_id": run_id, "tenant_id": tenant, "payload": {"request_id": id, "error": why}});
            job_runs::finish(pg, &run_id, false, &json!({"error": why}), ERROR_SUBJECT, &body)?;
            return Ok(Some(format!("{id} refused: {why}")));
        }
        Err(e) => return Err(e), // the lease expires and the run is picked up again
    };
    let result = run_pass(pg, s3, ev, &req).and_then(|(t, unknown)| {
        let mut report = if req.report.is_object() { req.report.clone() } else { json!({}) };
        report[format!("pass_{}", req.pass + 1)] = json!(t.deleted);
        if req.pass == 0 {
            with_tenant_tx(pg, &req.tenant, |c| {
                c.query(
                    "UPDATE compliance_requests SET status = 'running', pass = 1, report = $2::jsonb WHERE request_id = $1::uuid",
                    &[json!(req.id), report],
                )?;
                c.query(REQUEUE_SQL, &[json!(run_id), json!(0), json!(settle_minutes), json!({})])
            })?;
            return Ok(format!("pass 1 done, second pass in {settle_minutes} min"));
        }
        let mut left = count_left(pg, s3, &req)?;
        if unknown > 0 {
            left.insert("unidentified_events".into(), json!(unknown));
        }
        let status = if left.is_empty() { "completed" } else { "partial" };
        report["left"] = Value::Object(left);
        report.as_object_mut().map(|r| r.remove("error"));
        conclude(pg, &run_id, &req, status, &report)?;
        Ok(format!("{status} left={}", report["left"]))
    });
    let outcome = match result {
        Ok(s) => s,
        Err(e) if attempts < MAX_ATTEMPTS => {
            let wait = (1i64 << attempts.min(6)).min(60);
            pg.query(REQUEUE_SQL, &[json!(run_id), json!(attempts), json!(wait), json!({"last_error": e.to_string()})])?;
            format!("attempt {attempts} failed, retry in {wait} min: {e}")
        }
        Err(e) => {
            let mut report = if req.report.is_object() { req.report.clone() } else { json!({}) };
            report["error"] = json!(e.to_string());
            conclude(pg, &run_id, &req, "failed", &report)?;
            format!("failed: {e}")
        }
    };
    Ok(Some(format!("{id} {outcome}")))
}
