//! compliance.erase — destroy the personal data of one user or one tenant (deploy/docs/compliance-erase.md).
//!
//! Authority is an approved row in `compliance_requests` whose grace period is over; a NATS message only
//! wakes the worker up. Every step can be repeated. Data the user asked for after the approval is kept,
//! row by row. Two passes: when the grace period ends and again after `settle_minutes`.
//! "The work was done" (`execution`) and "nothing is left" (`verification`) are separate results; the
//! second comes from counting, never from "no error happened".

pub mod erase_log;
pub mod events;
pub mod reerase;
pub mod secrets;
pub mod streams;

use aura_memory::archive::{self, ArchiveStore};
use aura_memory::archive_file::{self, Row};
use aura_memory::job_runs;
use aura_memory::object_gc::{live_refs, ObjectStore, LOCK_KEYS_SQL};
use aura_memory::store::{with_tenant_tx, PgClient, StoreError};
use aura_s3::S3Error;
use chrono::{DateTime, Utc};
use erase_log::{EraseLog, Record};
use events::{read_facts, EventStore, Owners, Subject, Verdict};
use secrets::{personal_secret_name, SecretStore};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};

pub const JOB: &str = "compliance.erase";
pub const DONE_SUBJECT: &str = "aura.events.compliance.erase.done";
/// Finished, but personal data is left. Never treat this as erased.
pub const PARTIAL_SUBJECT: &str = "aura.events.compliance.erase.partial";
pub const ERROR_SUBJECT: &str = "aura.events.compliance.erase.error";
/// Longer than an issued upload URL works (15 min).
pub const SETTLE_MINUTES: i64 = 20;
const MAX_ATTEMPTS: i64 = 8;
const BATCH: usize = 200;
/// Renewed in every transaction, so it only runs out when the worker is gone.
const LEASE: &str = "10 minutes";
/// Until the erase log takes the record again.
const LOG_RETRY_SECS: i64 = 120;

/// Personal data this feature does not look at. Always listed with the result: even `clean` is not
/// "every copy in existence is gone".
pub const NOT_CHECKED: &[&str] = &["backups", "logs", "external_providers", "bundle_contents"];

/// Copies of `KEEP_DAYS` in `aura_backup.py` and `RETENTION_DAYS` in `aura-otlp-ingester`
/// (kept equal by `check-compliance-erase.sh`).
const BACKUP_DEFAULT_DAYS: i64 = 30;
const TRACE_RETENTION_DAYS: i64 = 5;

/// How each `NOT_CHECKED` scope is handled. Takes no input: the same fixed policy for every request.
pub fn not_checked_policy() -> Value {
    json!({
        "backups": {
            "handling": "expire_and_reerase_after_restore",
            "default_retention_days": BACKUP_DEFAULT_DAYS,
            "summary": format!("Backups expire after the retention period ({BACKUP_DEFAULT_DAYS} days by default; \
                the deployment may differ). After a restore, erasures are run again before the service opens."),
        },
        "logs": {
            "handling": "rotate_and_expire",
            "container_logs_default_max_file_size": "10Mi",
            "container_logs_default_max_files": 5,
            "otel_traces_retention_days": TRACE_RETENTION_DAYS,
            "phoenix_datasets_experiments_evaluations": "out_of_scope",
            "summary": format!("Erasure does not delete logs or traces. Container logs follow the cluster's rotation \
                (assumed kubelet/k3s default: 10Mi per file, up to 5 files per container). OTel traces expire after \
                {TRACE_RETENTION_DAYS} days. Phoenix datasets, experiments and evaluation results are out of scope of erasure."),
        },
        "external_providers": {
            "handling": "manual_operator_request",
            "summary": "The operator manually requests deletion from LLM providers and external MCP services.",
        },
        "bundle_contents": {
            "handling": "owner_responsibility_notice",
            "summary": "Personal data inside bundles is the owner's responsibility. The product does not inspect it \
                and only gives this notice.",
        },
    })
}

#[derive(Debug, thiserror::Error)]
pub enum EraseError {
    #[error("{0}")]
    Pg(#[from] StoreError),
    #[error("{0}")]
    S3(#[from] S3Error),
    #[error("events:{0}")]
    Events(String),
    #[error("secrets:{0}")]
    Secrets(String),
    #[error("erase_log:{0}")]
    Log(String),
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
    record: Record,
    /// When the restored backup was made: restored files carry the restore time.
    restored: Option<DateTime<Utc>>,
    run_id: String,
    /// Changes with every claim: see `tx`.
    lease: String,
}

impl Request {
    /// SQL side: `NULLIF($n, '')`.
    fn who(&self) -> Value {
        json!(self.principal.as_deref().unwrap_or(""))
    }
    fn refs_prefix(&self) -> String {
        format!("tenants/{}/refs/", self.tenant)
    }
    fn cutoff_time(&self) -> Result<DateTime<Utc>> {
        DateTime::parse_from_rfc3339(&self.cutoff)
            .map(|t| t.with_timezone(&Utc))
            .map_err(|_| EraseError::State("cutoff_invalid"))
    }
}

const LEASE_LOST: &str = "lease_lost";

/// Every write goes through here: it extends the lease and fails if another worker has taken over.
fn tx<C: PgClient, T>(
    pg: &mut C,
    req: &Request,
    f: impl FnOnce(&mut C) -> std::result::Result<T, StoreError>,
) -> std::result::Result<T, StoreError> {
    with_tenant_tx(pg, &req.tenant, |c| {
        let held = c.query(
            &format!(
                "UPDATE job_runs SET lease_until = now() + interval '{LEASE}' \
                 WHERE run_id = $1::uuid AND lease_token = $2::uuid AND state = 'running' RETURNING 1 AS n"
            ),
            &[json!(req.run_id), json!(req.lease)],
        )?;
        if held.is_empty() {
            return Err(StoreError::QueryFailed(LEASE_LOST.into()));
        }
        c.query("SET LOCAL lock_timeout = '5s'", &[])?;
        f(c)
    })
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
INSERT INTO memory_erased_sessions (tenant_id, session_id, request_id, cutoff) \
SELECT $1::uuid, jsonb_array_elements_text($2::jsonb), $3::uuid, $4::timestamptz \
ON CONFLICT (tenant_id, session_id) DO UPDATE SET request_id = EXCLUDED.request_id, \
cutoff = GREATEST(memory_erased_sessions.cutoff, EXCLUDED.cutoff)";
/// Conversations with other people: only the subject's own rows go, so the rest is reported.
const NOTE_SHARED_SQL: &str = "\
UPDATE compliance_requests SET shared_sessions = shared_sessions || (\
SELECT COALESCE(jsonb_agg(session_id), '[]') FROM compliance_erase_sessions(NULLIF($2, ''), $3::timestamptz) \
WHERE shared) WHERE request_id = $1::uuid";
const CLAIM_FILES_SQL: &str = "\
INSERT INTO memory_object_deletions \
(tenant_id, object_key, state, etag, last_modified, claimed_at, reason) \
SELECT $1::uuid, jsonb_array_elements_text($2::jsonb), 'pending', '', now(), now(), $3 \
ON CONFLICT (tenant_id, object_key) DO UPDATE SET state = 'pending', reason = EXCLUDED.reason, deleted_at = NULL";

/// When the user asked, per table (`memory_source_time`): a late write of an old turn is old data.
fn asked(table: &str) -> &'static str {
    match table {
        "memory_items" => "memory_source_time(metadata ->> 'turn_id', created_at)",
        "memory_edges" => "memory_source_time(props ->> 'turn_id', created_at)",
        "memory_topic_summaries" => "memory_source_time(last_processed_turn_id, updated_at)",
        "memory_chat_messages" => "memory_source_time(turn_id, created_at)",
        "agent_checkpoints" => "memory_source_time(run_id, created_at)",
        "agent_checkpoint_participants" => "last_seen_at",
        "control_chat_feedback" => "updated_at",
        _ => "created_at",
    }
}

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

const CKPT_COLS: &str = "regexp_replace(content_ref, '^s3://[^/]+/', '') AS file";
/// Anything newer than the cutoff is what the deletes before this left behind.
const GOES_ON: &str = "EXISTS (SELECT 1 FROM memory_chat_messages x WHERE x.session_id = s.session_id) \
OR EXISTS (SELECT 1 FROM memory_items x WHERE x.session_id = s.session_id) \
OR EXISTS (SELECT 1 FROM memory_topic_summaries x WHERE x.session_id = s.session_id) \
OR EXISTS (SELECT 1 FROM agent_checkpoints x WHERE x.session_id = s.session_id) \
OR EXISTS (SELECT 1 FROM agent_checkpoint_participants x WHERE x.session_id = s.session_id)";
const ITEM_COLS: &str = "id::text AS id, metadata #>> '{content_ref,key}' AS file";

/// One batch of conversations; `false` when none is left.
fn erase_sessions<C: PgClient>(pg: &mut C, req: &Request, t: &mut Tally) -> Result<bool> {
    let (who, cutoff) = (req.who(), json!(req.cutoff));
    Ok(tx(pg, req, |c| {
        let found = texts(&c.query(SESSIONS_SQL, &[who.clone(), cutoff.clone()])?, "session_id");
        if found.is_empty() {
            return Ok(false);
        }
        c.query(LOCK_SESSIONS_SQL, &[json!(req.tenant), json!(found)])?;
        // Someone may have joined, or a capture may have finished, while we waited.
        let s = json!(texts(
            &c.query(SESSIONS_AGAIN_SQL, &[who, cutoff.clone(), json!(found)])?,
            "session_id"
        ));
        c.query(FENCE_SQL, &[json!(req.tenant), s.clone(), json!(req.id), cutoff.clone()])?;
        t.add("sessions", s.as_array().map_or(0, Vec::len));
        let p = [s, cutoff];
        let del = |c: &mut C, table: &str, session: &str, returning: &str| {
            c.query(
                &format!("DELETE FROM {table} WHERE {session} {IN_1} AND {} < $2::timestamptz RETURNING {returning}", asked(table)),
                &p,
            )
        };
        let items = del(c, "memory_items", "session_id", ITEM_COLS)?;
        let edges = del(
            c,
            "memory_edges",
            "props ->> 'session_id'",
            "source_node_id::text AS source, target_node_id::text AS target",
        )?;
        let ckpt = del(c, "agent_checkpoints", "session_id", CKPT_COLS)?;
        t.add("checkpoints", ckpt.len());
        let ledger = c.query(
            &format!(
                "DELETE FROM agent_checkpoint_participants WHERE session_id {IN_1} AND last_seen_at < $2::timestamptz RETURNING 1 AS n"
            ),
            &p,
        )?;
        t.add("checkpoints", ledger.len());
        for (what, table) in [
            ("topic_summaries", "memory_topic_summaries"),
            ("chat_messages", "memory_chat_messages"),
            ("feedback", "control_chat_feedback"),
        ] {
            t.add(what, del(c, table, "session_id", "1 AS n")?.len());
        }
        // The catalog row stays when the conversation went on after the approval, without the old title.
        let gone = c.query(
            &format!("DELETE FROM memory_chat_sessions s WHERE s.session_id {IN_1} AND s.updated_at < $2::timestamptz \
                      AND NOT ({GOES_ON}) RETURNING 1 AS n"),
            &p,
        )?;
        t.add("chat_sessions", gone.len());
        c.query(
            &format!("UPDATE memory_chat_sessions s SET updated_at = GREATEST(s.updated_at, $2::timestamptz), \
                      title = COALESCE((SELECT t.topic_title FROM memory_topic_summaries t WHERE t.session_id = s.session_id ORDER BY t.updated_at DESC LIMIT 1), ''), \
                      summary = COALESCE((SELECT t.summary_text FROM memory_topic_summaries t WHERE t.session_id = s.session_id ORDER BY t.updated_at DESC LIMIT 1), '') \
                      WHERE s.session_id {IN_1}"),
            &p,
        )?;
        erase_dependents(c, req, &items, &edges, texts(&ckpt, "file"), t)?;
        Ok(true)
    })?)
}

/// The subject's rows outside those conversations (no session, or a conversation shared with others).
fn erase_leftovers<C: PgClient>(pg: &mut C, req: &Request, t: &mut Tally) -> Result<bool> {
    let p = [req.who(), json!(req.cutoff)];
    Ok(tx(pg, req, |c| {
        let del = |c: &mut C, table: &str, returning: &str| {
            let mine = format!("($1 = '' OR principal_id = $1) AND {} < $2::timestamptz", asked(table));
            c.query(
                &format!("DELETE FROM {table} WHERE {mine} AND id IN (SELECT id FROM {table} WHERE {mine} LIMIT 1000) RETURNING {returning}"),
                &p,
            )
        };
        let items = del(c, "memory_items", ITEM_COLS)?;
        let ckpt = del(c, "agent_checkpoints", CKPT_COLS)?;
        t.add("checkpoints", ckpt.len());
        let ledger = c.query(
            "DELETE FROM agent_checkpoint_participants \
             WHERE ($1 = '' OR principal_id = $1) AND last_seen_at < $2::timestamptz \
               AND (tenant_id, session_id, principal_id) IN ( \
                 SELECT tenant_id, session_id, principal_id FROM agent_checkpoint_participants \
                  WHERE ($1 = '' OR principal_id = $1) AND last_seen_at < $2::timestamptz LIMIT 1000) \
             RETURNING 1 AS n",
            &p,
        )?;
        t.add("checkpoints", ledger.len());
        let mut n = items.len() + ckpt.len() + ledger.len();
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

/// Whose rows of the archive go. Same rule as in PG: the subject's own rows, and rows that name nobody
/// in a conversation where nobody else took part.
#[derive(Default)]
struct ArchiveOwners {
    subject: Option<String>,
    by_session: BTreeMap<String, BTreeSet<String>>,
    /// Conversations this request has erased from PG.
    erased: HashSet<String>,
}
impl ArchiveOwners {
    fn others(&self, session: &str) -> bool {
        self.by_session.get(session).is_some_and(|w| w.iter().any(|p| Some(p) != self.subject.as_ref()))
    }
    fn joined(&self, session: &str) -> bool {
        self.erased.contains(session)
            || self.by_session.get(session).is_some_and(|w| self.subject.as_ref().is_some_and(|p| w.contains(p)))
    }
    fn goes(&self, row: &Row) -> bool {
        match (&self.subject, archive::named(row), archive_file::text(row, "session_id")) {
            (None, ..) => true,
            (Some(p), Some(who), _) => who == p,
            (_, None, Some(s)) => self.joined(s) && !self.others(s),
            (_, None, None) => false,
        }
    }
    /// Names nobody, and nothing else says whose it is.
    fn unowned(&self, row: &Row) -> bool {
        archive::named(row).is_none()
            && archive_file::text(row, "session_id")
                .is_none_or(|s| !self.erased.contains(s) && !self.by_session.contains_key(s))
    }
}

/// Take the subject's rows out of the archive files. A file is replaced by a new one, never changed.
/// No cutoff here: archived rows are at least 24 months old, an approval is not.
/// Runs after the PG rows are gone, so a file written meanwhile cannot bring them back
/// (`aura_memory::archive`).
fn erase_archive<C: PgClient, S: ArchiveStore>(pg: &mut C, s3: &S, req: &Request, t: &mut Tally) -> Result<()> {
    while tx(pg, req, |c| archive::discard_some(c, s3))? > 0 {}
    let files = tx(pg, req, |c| {
        c.query(
            "SELECT object_key, partition_name FROM memory_archive_files WHERE state = 'archived' ORDER BY object_key",
            &[],
        )
    })?;
    let mut who = ArchiveOwners { subject: req.principal.clone(), ..ArchiveOwners::default() };
    if req.principal.is_some() && !files.is_empty() {
        let mut sessions = BTreeSet::new();
        for key in texts(&files, "object_key") {
            for row in tx(pg, req, |c| archive::read_file(c, s3, &key))? {
                let Some(s) = archive_file::text(&row, "session_id") else { continue };
                sessions.insert(s.to_string());
                if let Some(p) = archive::named(&row) {
                    who.by_session.entry(s.into()).or_default().insert(p.into());
                }
            }
        }
        let sessions: Vec<String> = sessions.into_iter().collect();
        for some in sessions.chunks(BATCH) {
            let known = tx(pg, req, |c| owners(c, req, some))?;
            for (s, w) in known.by_session {
                who.by_session.entry(s).or_default().extend(w);
            }
            who.erased.extend(known.erased);
        }
        // Must be on record before the rows that show it are gone.
        let shared: Vec<&String> = sessions.iter().filter(|s| who.joined(s) && who.others(s)).collect();
        tx(pg, req, |c| {
            c.query(
                "UPDATE compliance_requests SET shared_sessions = shared_sessions || $2::jsonb WHERE request_id = $1::uuid",
                &[json!(req.id), json!(shared)],
            )
        })?;
    }
    let mut unowned = 0;
    for f in &files {
        let old = f["object_key"].as_str().unwrap_or("");
        let rows = tx(pg, req, |c| archive::read_file(c, s3, old))?;
        let (gone, kept): (Vec<Row>, Vec<Row>) = rows.into_iter().partition(|r| who.goes(r));
        unowned += kept.iter().filter(|r| who.unowned(r)).count();
        if !gone.is_empty() {
            replace_file(pg, s3, req, (old, f["partition_name"].as_str().unwrap_or("")), &gone, &kept, t)?;
        }
    }
    while tx(pg, req, |c| archive::discard_some(c, s3))? > 0 {}
    tx(pg, req, |c| {
        c.query(
            "UPDATE compliance_requests SET progress = progress || jsonb_build_object('archive_unowned', $2::bigint) \
             WHERE request_id = $1::uuid",
            &[json!(req.id), json!(unowned)],
        )
    })?;
    Ok(())
}

/// What an archived row points to: `refs/` key.
fn row_file(row: &Row) -> Option<String> {
    let meta: Value = archive_file::text(row, "metadata").and_then(|m| serde_json::from_str(m).ok()).unwrap_or_default();
    meta.pointer("/content_ref/key").and_then(Value::as_str).map(str::to_string)
}

fn replace_file<C: PgClient, S: ArchiveStore>(
    pg: &mut C,
    s3: &S,
    req: &Request,
    (old, partition): (&str, &str),
    gone: &[Row],
    kept: &[Row],
    t: &mut Tally,
) -> Result<()> {
    let new = archive::new_key(&req.tenant, partition);
    if !kept.is_empty() {
        tx(pg, req, |c| archive::reserve(c, &req.tenant, &new, partition))?;
    }
    tx(pg, req, |c| {
        let changed = || StoreError::QueryFailed("archive_file_changed".into());
        // Someone else's erasure may have replaced it since it was read; then start over.
        if !archive::hold(c, old, "archived")? {
            return Err(changed());
        }
        if !kept.is_empty() {
            if !archive::hold(c, &new, "writing")? {
                return Err(changed());
            }
            archive::write_file(c, s3, &new, kept)?;
            c.query(
                "UPDATE memory_archive_files SET state = 'archived', archived_at = now() WHERE object_key = $1",
                &[json!(new)],
            )?;
            // Moving a reference is not a new one: the files stay protected throughout.
            c.query(
                "UPDATE memory_content_refs SET ref_id = $2 WHERE ref_kind = 'archive' AND ref_id = $1",
                &[json!(old), json!(new)],
            )?;
        }
        let used: BTreeSet<String> = kept.iter().filter_map(row_file).collect();
        c.query(
            "DELETE FROM memory_content_refs WHERE ref_kind = 'archive' AND ref_id IN ($1, $2) \
             AND object_key NOT IN (SELECT jsonb_array_elements_text($3::jsonb))",
            &[json!(old), json!(new), json!(used)],
        )?;
        c.query("UPDATE memory_archive_files SET state = 'discard' WHERE object_key = $1", &[json!(old)])?;
        let items: Vec<Value> = gone
            .iter()
            .map(|r| json!({"id": archive_file::text(r, "id")}))
            .collect();
        erase_dependents(c, req, &items, &[], vec![], t)?;
        // Marked for deletion in small batches by `recheck_shared`.
        let files: BTreeSet<String> = gone.iter().filter_map(row_file).collect();
        c.query(
            "UPDATE compliance_requests SET shared_keys = shared_keys || $2::jsonb WHERE request_id = $1::uuid",
            &[json!(req.id), json!(files)],
        )
    })?;
    Ok(())
}

/// Files that were in use when a row naming them was erased. Often the other user was just a later
/// batch of the same request, so try again now that all rows are gone; the rest stays on the list.
fn recheck_shared<C: PgClient>(pg: &mut C, req: &Request) -> Result<()> {
    let rows = tx(pg, req, |c| {
        c.query(
            "SELECT DISTINCT jsonb_array_elements_text(shared_keys) AS k FROM compliance_requests WHERE request_id = $1::uuid",
            &[json!(req.id)],
        )
    })?;
    for keys in texts(&rows, "k").chunks(BATCH) {
        tx(pg, req, |c| {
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
        let (more, last) = tx(pg, req, |c| {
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
        tx(pg, req, |c| claim_files(c, req, keys).map(|_| ()))?;
        Ok(())
    })
}

/// Pages of `refs/` keys written before the cutoff.
fn each_file<S: ObjectStore>(s3: &S, req: &Request, mut f: impl FnMut(Vec<String>) -> Result<()>) -> Result<()> {
    let cutoff = req.cutoff_time()?;
    let mut token = None;
    loop {
        let page = s3.list(&req.refs_prefix(), None, token.as_deref())?;
        let seen = |t: DateTime<Utc>| req.restored.map_or(t, |r| t.min(r));
        f(page.objects.into_iter().filter(|o| seen(o.last_modified) < cutoff).map(|o| o.key).collect())?;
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
        let keys = tx(pg, req, |c| {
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
        tx(pg, req, |c| {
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

/// Personal secrets last changed before the approval: K8s value first, then what refers to it.
/// The row stays locked meanwhile, so a value the user saves at the same moment is not lost or left over.
fn erase_secrets<C: PgClient, K: SecretStore>(pg: &mut C, k8s: &K, req: &Request, t: &mut Tally) -> Result<()> {
    const MINE: &str = "($1 = '' OR principal_id = $1) AND updated_at < $2::timestamptz";
    let p = [req.who(), json!(req.cutoff)];
    let ids = tx(pg, req, |c| c.query(&format!("SELECT id::text AS id FROM control_user_secrets WHERE {MINE}"), &p))?;
    let mut failure = None;
    for id in texts(&ids, "id") {
        let done = tx(pg, req, |c| {
            let row = c.query(
                &format!("SELECT principal_id, k8s_name FROM control_user_secrets WHERE {MINE} AND id = $3::uuid FOR UPDATE"),
                &[p[0].clone(), p[1].clone(), json!(id)],
            )?;
            let Some(row) = row.first() else { return Ok(Ok(false)) };
            let name = personal_secret_name(&req.tenant, row["principal_id"].as_str().unwrap_or(""), &id);
            if row["k8s_name"] != name.as_str() {
                return Ok(Err("unexpected_name".to_string())); // counted as left
            }
            if let Err(e) = k8s.delete(&name) {
                return Ok(Err(e));
            }
            c.query("DELETE FROM user_meta_items WHERE user_secret_id = $1::uuid", &[json!(id)])?;
            c.query("DELETE FROM control_user_secrets WHERE id = $1::uuid", &[json!(id)])?;
            Ok(Ok(true))
        })?;
        match done {
            Ok(n) => t.add("personal_secrets", usize::from(n)),
            Err(e) if e == "unexpected_name" => {}
            Err(e) => failure = Some(e),
        }
    }
    failure.map_or(Ok(()), |e| Err(EraseError::Secrets(e)))
}

/// Who takes part in these conversations, now or before this request erased them.
fn owners<C: PgClient>(c: &mut C, req: &Request, sessions: &[String]) -> std::result::Result<Owners, StoreError> {
    let mut o = Owners::default();
    let rows = c.query(
        &format!(
            "SELECT session_id, principal_id FROM memory_chat_sessions WHERE session_id {IN_1} \
             UNION SELECT session_id, principal_id FROM memory_chat_messages WHERE session_id {IN_1} \
             UNION SELECT session_id, principal_id FROM memory_items WHERE session_id {IN_1} AND principal_id IS NOT NULL \
             UNION SELECT session_id, principal_id FROM agent_checkpoints WHERE session_id {IN_1} \
             UNION SELECT session_id, principal_id FROM agent_checkpoint_participants WHERE session_id {IN_1}"
        ),
        &[json!(sessions)],
    )?;
    for r in &rows {
        if let (Some(s), Some(p)) = (r["session_id"].as_str(), r["principal_id"].as_str().filter(|p| *p != "unknown")) {
            o.by_session.entry(s.into()).or_default().insert(p.into());
        }
    }
    let erased = c.query(
        &format!("SELECT session_id FROM memory_erased_sessions WHERE session_id {IN_1} AND request_id = $2::uuid"),
        &[json!(sessions), json!(req.id)],
    )?;
    o.erased = texts(&erased, "session_id").into_iter().collect();
    Ok(o)
}

/// Read each stream once over both passes and all retries: the position is saved with every page.
fn erase_events<C: PgClient, E: EventStore>(pg: &mut C, ev: &E, req: &Request, t: &mut Tally) -> Result<()> {
    let subject = Subject { tenant: req.tenant.clone(), principal: req.principal.clone(), cutoff: req.cutoff_time()? };
    let rows = tx(pg, req, |c| {
        c.query("SELECT progress FROM compliance_requests WHERE request_id = $1::uuid", &[json!(req.id)])
    })?;
    let mut progress = rows.first().map(|r| r["progress"].clone()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    for stream in ev.streams() {
        let end = ev.last_seq(stream).map_err(EraseError::Events)?;
        let mut at = progress[*stream].as_u64().unwrap_or(1);
        if at > end + 1 {
            at = 1; // the stream was recreated
        }
        while at <= end {
            let (page, next) = ev.read(stream, at, end).map_err(EraseError::Events)?;
            let facts: Vec<_> = page.iter().filter_map(|m| Some((m, read_facts(&m.subject, &m.data)?))).collect();
            let mut sessions: Vec<String> = facts
                .iter()
                .filter(|(_, f)| f.tenant.as_deref() == Some(&subject.tenant))
                .filter_map(|(_, f)| f.session.clone())
                .collect();
            sessions.sort();
            sessions.dedup();
            let owners = if sessions.is_empty() { Owners::default() } else { tx(pg, req, |c| owners(c, req, &sessions))? };
            let (mut deleted, mut unknown) = (0, 0);
            for (m, f) in &facts {
                match subject.judge(f, m.time, &owners) {
                    Verdict::Erase => {
                        ev.delete(stream, m.seq).map_err(EraseError::Events)?;
                        deleted += 1;
                    }
                    Verdict::Unknown => unknown += 1,
                    Verdict::Keep => {}
                }
            }
            at = next.unwrap_or(end + 1);
            progress[*stream] = json!(at);
            progress["unidentified"] = json!(progress["unidentified"].as_u64().unwrap_or(0) + unknown);
            tx(pg, req, |c| {
                c.query(
                    "UPDATE compliance_requests SET progress = $2::jsonb WHERE request_id = $1::uuid",
                    &[json!(req.id), progress.clone()],
                )
            })?;
            t.add("events", deleted);
        }
    }
    Ok(())
}

/// One store being down does not stop the others; the pass is then repeated as a whole.
fn run_pass<C: PgClient, S: ArchiveStore, E: EventStore, K: SecretStore>(
    pg: &mut C,
    s3: &S,
    ev: &E,
    k8s: &K,
    req: &Request,
    t: &mut Tally,
) -> Result<()> {
    let secrets = erase_secrets(pg, k8s, req, t);
    if req.principal.is_some() {
        tx(pg, req, |c| c.query(NOTE_SHARED_SQL, &[json!(req.id), req.who(), json!(req.cutoff)]))?;
    }
    while erase_sessions(pg, req, t)? {}
    while erase_leftovers(pg, req, t)? {}
    erase_archive(pg, s3, req, t)?;
    recheck_shared(pg, req)?;
    erase_attachments(pg, req, t)?;
    if req.principal.is_none() {
        claim_tenant_files(pg, s3, req)?;
    }
    let files = delete_files(pg, s3, req, t);
    let events = erase_events(pg, ev, req, t);
    secrets.and(files).and(events)
}

/// Objects under `archive/` that no `archived` record describes: nobody can say what is in them.
fn unknown_archive_files<C: PgClient, S: ObjectStore>(pg: &mut C, s3: &S, req: &Request) -> Result<usize> {
    let (prefix, mut token, mut unknown) = (format!("tenants/{}/archive/", req.tenant), None, 0);
    loop {
        let page = s3.list(&prefix, None, token.as_deref())?;
        let keys: Vec<String> = page.objects.into_iter().map(|o| o.key).collect();
        let known = tx(pg, req, |c| {
            c.query(
                &format!("SELECT 1 AS n FROM memory_archive_files WHERE state = 'archived' AND object_key {IN_1}"),
                &[json!(keys)],
            )
        })?;
        unknown += keys.len() - known.len();
        token = page.next;
        if token.is_none() {
            return Ok(unknown);
        }
    }
}

/// Count again what is there, by why it is there. Zeroes are left out.
fn verify<C: PgClient, S: ObjectStore>(pg: &mut C, s3: &S, req: &Request) -> Result<(&'static str, Value)> {
    let missing = || EraseError::State("counts_missing");
    let rows = tx(pg, req, |c| {
        c.query(
            "SELECT compliance_erase_counts(NULLIF($1, ''), $2::timestamptz) AS n, \
             (SELECT count(DISTINCT k) FROM jsonb_array_elements_text(shared_keys) k) AS files, \
             (SELECT count(DISTINCT k) FROM jsonb_array_elements_text(shared_sessions) k) AS sessions, \
             COALESCE((progress ->> 'unidentified')::bigint, 0) AS events, \
             COALESCE((progress ->> 'archive_unowned')::bigint, 0) AS archive_unowned \
             FROM compliance_requests WHERE request_id = $3::uuid",
            &[req.who(), json!(req.cutoff), json!(req.id)],
        )
    })?;
    let row = rows.first().ok_or_else(missing)?;
    // Files nobody is recorded for, by neither an upload record nor a row that uses them.
    let mut unowned = 0;
    each_file(s3, req, |keys| {
        unowned += tx(pg, req, |c| {
            let known = c.query(&format!("SELECT object_key FROM control_attachments WHERE object_key {IN_1}"), &[json!(keys)])?;
            let known: HashSet<String> = texts(&known, "object_key").into_iter().collect();
            let live = live_refs(c, &req.tenant, &keys)?;
            Ok(keys.iter().filter(|k| !known.contains(*k) && !live.contains(*k)).count())
        })?;
        Ok(())
    })?;
    let archive = unknown_archive_files(pg, s3, req)?;
    let of = |group: &str, extra: &[(&str, Value)]| -> Result<Map<String, Value>> {
        let base = row["n"][group].as_object().ok_or_else(missing)?;
        let mut out = Map::new();
        for (k, v) in base.iter().map(|(k, v)| (k.as_str(), v)).chain(extra.iter().map(|(k, v)| (*k, v))) {
            if v.as_u64().ok_or_else(missing)? > 0 {
                out.insert(k.into(), v.clone());
            }
        }
        Ok(out)
    };
    let not_erased = of(
        "erase",
        &[
            ("shared_sessions", row["sessions"].clone()),
            ("shared_files", row["files"].clone()),
            ("archive_files", json!(archive)),
        ],
    )?;
    let unverifiable = of("unverifiable", &[("unowned_files", json!(unowned)), ("unidentified_events", row["events"].clone()), ("unowned_archived_items", row["archive_unowned"].clone())])?;
    let retained = of("retained", &[])?;
    let status = match (not_erased.is_empty() && unverifiable.is_empty(), retained.is_empty()) {
        (true, true) => "clean",
        (true, false) => "retained",
        _ => "residual",
    };
    Ok((status, json!({"status": status, "not_erased": not_erased, "unverifiable": unverifiable, "retained": retained})))
}

enum Begin {
    Go(Box<Request>),
    /// Cancelled while the job was being picked up.
    Cancelled,
    /// The grace period is not over: seconds left.
    Wait(i64),
}

/// The point of no return. Locks the request, so a cancellation either wins or comes too late.
fn begin<C: PgClient>(pg: &mut C, run_id: &str, lease: &str, tenant: &str, id: &str) -> Result<Begin> {
    let rows = with_tenant_tx(pg, tenant, |c| {
        let rows = c.query(
            "SELECT scope, principal_id, status, pass, report, approved_at, execute_after, origin, origin_ref, subject_hash, \
             CEIL(EXTRACT(EPOCH FROM execute_after - now()))::bigint AS wait \
             FROM compliance_requests WHERE request_id = $1::uuid FOR UPDATE",
            &[json!(id)],
        )?;
        c.query(
            "UPDATE compliance_requests SET status = 'running' \
             WHERE request_id = $1::uuid AND status = 'approved' AND execute_after <= now()",
            &[json!(id)],
        )?;
        Ok(rows)
    })?;
    let r = rows.first().ok_or(EraseError::State("request_not_found"))?;
    match r["status"].as_str() {
        Some("cancelled") => return Ok(Begin::Cancelled),
        Some("approved") => {
            let wait = r["wait"].as_i64().ok_or(EraseError::State("execute_after_missing"))?;
            if wait > 0 {
                return Ok(Begin::Wait(wait));
            }
        }
        Some("running") => {}
        _ => return Err(EraseError::State("request_not_approved")),
    }
    let principal = r["principal_id"].as_str().filter(|p| !p.is_empty()).map(str::to_string);
    // `None` means the whole tenant, so a user request without a user must never get that far.
    if (r["scope"] == "tenant") != principal.is_none() {
        return Err(EraseError::State("request_subject_invalid"));
    }
    let record = Record::parse(&json!({
        "request_id": id, "tenant_id": tenant, "scope": r["scope"], "subject_hash": r["subject_hash"],
        "approved_at": r["approved_at"], "execute_after": r["execute_after"],
    }))
    .map_err(|_| EraseError::State("erase_log_record_invalid"))?;
    Ok(Begin::Go(Box::new(Request {
        id: id.to_string(),
        tenant: tenant.to_string(),
        principal,
        cutoff: r["approved_at"].as_str().ok_or(EraseError::State("request_not_approved"))?.to_string(),
        pass: r["pass"].as_i64().unwrap_or(0),
        report: if r["report"].is_object() { r["report"].clone() } else { json!({}) },
        envelope: json!({"scope": r["scope"], "origin": r["origin"], "origin_ref": r["origin_ref"], "subject_hash": r["subject_hash"]}),
        record,
        restored: None,
        run_id: run_id.to_string(),
        lease: lease.to_string(),
    })))
}

/// End the request and its job run together with the event that announces it.
fn conclude<C: PgClient>(pg: &mut C, req: &Request, verification: Option<&str>, report: &Value) -> Result<()> {
    let (status, subject) = match verification {
        Some("clean") => ("finished", DONE_SUBJECT),
        Some(_) => ("finished", PARTIAL_SUBJECT),
        None => ("failed", ERROR_SUBJECT),
    };
    let mut report = report.clone();
    report["not_checked"] = json!(NOT_CHECKED);
    report["not_checked"] = json!(NOT_CHECKED);
    report["not_checked_policy"] = not_checked_policy();
    let mut payload = req.envelope.clone();
    payload["request_id"] = json!(req.id);
    for k in ["execution", "verification", "not_checked", "not_checked_policy"] {
        payload[k] = report[k].clone();
    }
    let event = json!({
        "type": subject.trim_start_matches("aura.events."), "id": req.run_id, "run_id": req.run_id,
        "tenant_id": req.tenant, "occurred_at": Utc::now().to_rfc3339(), "payload": payload,
    });
    tx(pg, req, |c| {
        // Never-approved plans must not keep naming an erased user.
        c.query(
            "DELETE FROM compliance_requests WHERE status = 'planned' AND ($1 = '' OR principal_id = $1)",
            &[req.who()],
        )?;
        c.query(
            "UPDATE compliance_requests SET status = $2, verification = NULLIF($4, ''), report = $3::jsonb, \
             finished_at = now(), principal_id = NULL, shared_keys = '[]', shared_sessions = '[]', progress = '{}' \
             WHERE request_id = $1::uuid",
            &[json!(req.id), json!(status), report.clone(), json!(verification.unwrap_or(""))],
        )?;
        let summary = json!({"status": status, "verification": verification});
        job_runs::finish(c, &req.run_id, status != "failed", &summary, subject, &event)
    })?;
    Ok(())
}

pub const CLAIM_RUN_SQL: &str = "\
UPDATE job_runs SET state = 'running', attempts = attempts + 1, lease_until = now() + interval '10 minutes', \
lease_token = gen_random_uuid(), started_at = COALESCE(started_at, now()) WHERE run_id = (\
SELECT run_id FROM job_runs WHERE job = 'compliance.erase' \
AND ((state = 'queued' AND not_before <= now()) OR (state = 'running' AND lease_until < now())) \
ORDER BY not_before LIMIT 1 FOR UPDATE SKIP LOCKED) \
RETURNING run_id::text AS run_id, lease_token::text AS lease, ref, attempts";

const REQUEUE_SQL: &str = "\
UPDATE job_runs SET state = 'queued', lease_until = NULL, attempts = $3::bigint::int, \
not_before = now() + make_interval(secs => $4::bigint::int), report = report || $5::jsonb \
WHERE run_id = $1::uuid AND lease_token = $2::uuid AND state = 'running'";

/// Process one due request. `Ok(None)` = nothing to do; otherwise what happened to it.
pub fn process_next<C: PgClient, S: ArchiveStore, E: EventStore, K: SecretStore, L: EraseLog>(
    pg: &mut C,
    s3: &S,
    ev: &E,
    k8s: &K,
    log: &L,
    settle_minutes: i64,
) -> Result<Option<String>> {
    let rows = pg.query(CLAIM_RUN_SQL, &[])?;
    process(pg, (s3, ev, k8s, log), rows, settle_minutes, None)
}

/// Only this job run, and only when it is due.
fn process_run<C: PgClient, S: ArchiveStore, E: EventStore, K: SecretStore, L: EraseLog>(
    pg: &mut C,
    stores: (&S, &E, &K, &L),
    run_id: &str,
    restored: DateTime<Utc>,
) -> Result<Option<String>> {
    let sql = CLAIM_RUN_SQL.replace("WHERE job = 'compliance.erase'", "WHERE job = 'compliance.erase' AND run_id = $1::uuid");
    let rows = pg.query(&sql, &[json!(run_id)])?;
    process(pg, stores, rows, 0, Some(restored))
}

fn process<C: PgClient, S: ArchiveStore, E: EventStore, K: SecretStore, L: EraseLog>(
    pg: &mut C,
    (s3, ev, k8s, log): (&S, &E, &K, &L),
    rows: Vec<Value>,
    settle_minutes: i64,
    restored: Option<DateTime<Utc>>,
) -> Result<Option<String>> {
    let Some(run) = rows.first() else { return Ok(None) };
    let text = |v: &Value| v.as_str().unwrap_or("").to_string();
    let (run_id, lease) = (text(&run["run_id"]), text(&run["lease"]));
    let (tenant, id) = (text(&run["ref"]["tenant_id"]), text(&run["ref"]["request_id"]));
    let attempts = run["attempts"].as_i64().unwrap_or(1);
    let requeue = |attempts: i64, secs: i64, note: Value| [json!(run_id), json!(lease), json!(attempts), json!(secs), note];

    let mut req = match begin(pg, &run_id, &lease, &tenant, &id) {
        Ok(Begin::Go(r)) => *r,
        Ok(Begin::Cancelled) => {
            pg.query(
                "UPDATE job_runs SET state = 'cancelled', finished_at = now(), lease_until = NULL WHERE run_id = $1::uuid",
                &[json!(run_id)],
            )?;
            return Ok(Some(format!("{id} cancelled")));
        }
        Ok(Begin::Wait(secs)) => {
            pg.query(REQUEUE_SQL, &requeue(0, secs, json!({})))?;
            return Ok(Some(format!("{id} waits {secs} s for the grace period")));
        }
        Err(EraseError::State(why)) => {
            // Not an approved request: record it and never retry.
            let body = json!({"type": "compliance.erase.error", "run_id": run_id, "tenant_id": tenant, "payload": {"request_id": id, "error": why}});
            job_runs::finish(pg, &run_id, false, &json!({"error": why}), ERROR_SUBJECT, &body)?;
            return Ok(Some(format!("{id} refused: {why}")));
        }
        Err(e) => return Err(e), // the lease expires and the run is picked up again
    };

    req.restored = restored;
    // Before the first deletion: a backup restored later must know about this request.
    if let Err(e) = log.append(&req.record) {
        pg.query(REQUEUE_SQL, &requeue(attempts - 1, LOG_RETRY_SECS, json!({"last_error": format!("erase_log:{e}")})))?;
        return Ok(Some(format!("{id} waits for the erase log: {e}")));
    }

    let mut tally = Tally::default();
    let mut result = run_pass(pg, s3, ev, k8s, &req, &mut tally);
    let mut report = req.report.clone();
    for (what, n) in &tally.deleted {
        let before = report["execution"]["deleted"][*what].as_u64().unwrap_or(0);
        report["execution"]["deleted"][*what] = json!(before + *n as u64);
    }
    if result.is_ok() && req.pass > 0 {
        match verify(pg, s3, &req) {
            Ok((status, found)) => {
                report["execution"]["status"] = json!("succeeded");
                report["verification"] = found;
                report["not_checked"] = json!(NOT_CHECKED);
                conclude(pg, &req, Some(status), &report)?;
                return Ok(Some(format!("{id} finished: execution=succeeded verification={}", report["verification"])));
            }
            Err(e) => result = Err(e),
        }
    }
    let error = match &result {
        Ok(()) => None,
        // Another worker took over and does the rest.
        Err(e) if e.to_string().contains(LEASE_LOST) => return Ok(Some(format!("{id} lost its lease"))),
        Err(e) => Some(e.to_string()),
    };
    if let Some(e) = error.as_ref().filter(|_| attempts >= MAX_ATTEMPTS) {
        report["execution"]["status"] = json!("failed");
        report["execution"]["error"] = json!(e);
        report["verification"] = json!({"status": "not_done"});
        report["not_checked"] = json!(NOT_CHECKED);
        conclude(pg, &req, None, &report)?;
        return Ok(Some(format!("{id} failed: {e}")));
    }
    let (pass, attempts, secs) = match error {
        None => (1, 0, settle_minutes * 60),
        Some(_) => (req.pass, attempts, (60i64 << attempts.min(6)).min(3600)),
    };
    let line = match &error {
        None => format!("{id} pass 1 done, second pass in {settle_minutes} min"),
        Some(e) => format!("{id} attempt {attempts} failed, retry in {} min: {e}", secs / 60),
    };
    tx(pg, &req, |c| {
        c.query(
            "UPDATE compliance_requests SET pass = $2::bigint::int, report = $3::jsonb WHERE request_id = $1::uuid",
            &[json!(req.id), json!(pass), report],
        )?;
        c.query(REQUEUE_SQL, &requeue(attempts, secs, error.map_or(json!({}), |e| json!({"last_error": e}))))
    })?;
    Ok(Some(line))
}

#[cfg(test)]
mod tests {
    use super::*;
    use aura_s3::{Object, Page};
    use erase_log::fake::{record, Log};
    use events::Message;

    /// Any use means the erasure started.
    struct Untouched;
    impl ObjectStore for Untouched {
        fn list(&self, _: &str, _: Option<&str>, _: Option<&str>) -> std::result::Result<Page, S3Error> {
            panic!("erasure started")
        }
        fn head(&self, _: &str) -> std::result::Result<Option<Object>, S3Error> {
            panic!("erasure started")
        }
        fn delete_if_match(&self, _: &str, _: &str) -> std::result::Result<(), S3Error> {
            panic!("erasure started")
        }
    }
    impl ArchiveStore for Untouched {
        fn put(&self, _: &str, _: &[u8]) -> std::result::Result<(), S3Error> {
            panic!("erasure started")
        }
        fn get(&self, _: &str) -> std::result::Result<Vec<u8>, S3Error> {
            panic!("erasure started")
        }
    }
    impl EventStore for Untouched {
        fn streams(&self) -> &'static [&'static str] {
            panic!("erasure started")
        }
        fn last_seq(&self, _: &str) -> std::result::Result<u64, String> {
            panic!("erasure started")
        }
        fn read(&self, _: &str, _: u64, _: u64) -> std::result::Result<(Vec<Message>, Option<u64>), String> {
            panic!("erasure started")
        }
        fn delete(&self, _: &str, _: u64) -> std::result::Result<(), String> {
            panic!("erasure started")
        }
    }
    impl SecretStore for Untouched {
        fn delete(&self, _: &str) -> std::result::Result<(), String> {
            panic!("erasure started")
        }
    }

    struct Pg {
        r: Record,
        requeued: Vec<Value>,
    }
    impl PgClient for Pg {
        fn query(&mut self, sql: &str, p: &[Value]) -> std::result::Result<Vec<Value>, StoreError> {
            let r = &self.r;
            Ok(match sql {
                CLAIM_RUN_SQL => vec![json!({"run_id": "run", "lease": "l", "attempts": 3,
                    "ref": {"tenant_id": r.tenant_id, "request_id": r.request_id}})],
                REQUEUE_SQL => {
                    self.requeued = p.to_vec();
                    vec![]
                }
                s if s.starts_with("SELECT scope, principal_id") => vec![json!({"scope": "user", "principal_id": "alice",
                    "status": "approved", "pass": 0, "report": {}, "approved_at": r.approved_at.to_rfc3339(),
                    "execute_after": r.execute_after.to_rfc3339(), "origin": "manual", "subject_hash": r.subject_hash, "wait": 0})],
                s if s.starts_with("UPDATE job_runs SET lease_until") => panic!("erasure started"),
                _ => vec![],
            })
        }
    }

    #[test]
    fn nothing_is_erased_while_the_erase_log_cannot_be_written() {
        let r = record("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "11111111-1111-4111-8111-111111111111", Some("alice"), 30);
        let mut pg = Pg { r, requeued: vec![] };
        let log = Log::default();
        log.down.set(true);
        let line = process_next(&mut pg, &Untouched, &Untouched, &Untouched, &log, 0).unwrap().unwrap();
        assert!(line.contains("waits for the erase log"), "{line}");
        assert_eq!(pg.requeued[2], json!(2), "the retry does not use up an attempt");
        assert_eq!(pg.requeued[3], json!(LOG_RETRY_SECS));
    }

    #[test]
    fn every_unchecked_scope_has_one_fixed_policy() {
        assert_eq!(NOT_CHECKED, ["backups", "logs", "external_providers", "bundle_contents"]);
        let policy = not_checked_policy();
        let keys: BTreeSet<&str> = policy.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, NOT_CHECKED.iter().copied().collect());
        assert_eq!(policy["backups"]["default_retention_days"], 30);
        assert_eq!(policy["logs"]["container_logs_default_max_file_size"], "10Mi");
        assert_eq!(policy["logs"]["container_logs_default_max_files"], 5);
        assert_eq!(policy["logs"]["otel_traces_retention_days"], 5);
        assert_eq!(policy["logs"]["phoenix_datasets_experiments_evaluations"], "out_of_scope");
        assert_eq!(policy["external_providers"]["handling"], "manual_operator_request");
        assert_eq!(policy["bundle_contents"]["handling"], "owner_responsibility_notice");

        let doc = include_str!("../../../deploy/docs/compliance-erase.md");
        let section = doc.split("### 결과에 적는 처리 방식 (`not_checked_policy`)").nth(1).unwrap();
        let example = section.split("```json\n").nth(1).unwrap().split("```").next().unwrap();
        assert_eq!(serde_json::from_str::<Value>(example).unwrap(), policy, "the documented example differs");
    }

    /// Keeps what `conclude` writes.
    #[derive(Default)]
    struct Written {
        report: Value,
        subject: Value,
        event: Value,
    }
    impl PgClient for Written {
        fn query(&mut self, sql: &str, p: &[Value]) -> std::result::Result<Vec<Value>, StoreError> {
            if sql.starts_with("UPDATE compliance_requests SET status") {
                self.report = p[2].clone();
            } else if p.len() == 5 && p[4]["payload"].is_object() {
                (self.subject, self.event) = (p[3].clone(), p[4].clone());
            }
            Ok(vec![json!({"n": 1})])
        }
    }

    #[test]
    fn every_conclusion_carries_the_policy_in_report_and_event() {
        let r = record("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "11111111-1111-4111-8111-111111111111", Some("alice"), 30);
        let mut pg = Pg { r, requeued: vec![] };
        let Ok(Begin::Go(req)) = begin(&mut pg, "run", "l", "11111111-1111-4111-8111-111111111111", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") else {
            panic!("request did not begin")
        };
        for (verdict, subject) in
            [(Some("clean"), DONE_SUBJECT), (Some("retained"), PARTIAL_SUBJECT), (Some("residual"), PARTIAL_SUBJECT), (None, ERROR_SUBJECT)]
        {
            let found = json!({"status": verdict.unwrap_or("not_done")});
            let mut out = Written::default();
            conclude(&mut out, &req, verdict, &json!({"execution": {}, "verification": found})).unwrap();
            assert_eq!(out.subject, subject);
            assert_eq!(out.report["verification"], found);
            assert_eq!(out.report["not_checked"], json!(NOT_CHECKED));
            assert_eq!(out.report["not_checked_policy"], not_checked_policy());
            for k in ["not_checked", "not_checked_policy"] {
                assert_eq!(out.event["payload"][k], out.report[k], "{subject} {k}");
            }
        }
    }
}
