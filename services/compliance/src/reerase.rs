//! After a restore: run again every erasure of the erase log that the restored database has not finished.
//! `aura_backup.py restore` leaves a pending `compliance.reerase` job run; only a complete run here ends it.

use crate::erase_log::{EraseLog, Record};
use crate::events::EventStore;
use crate::secrets::SecretStore;
use crate::{process_run, EraseError, Result};
use aura_memory::archive::ArchiveStore;
use aura_memory::store::{with_tenant_tx, PgClient, StoreError};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub const JOB: &str = "compliance.reerase";

const PENDING_SQL: &str = "\
SELECT run_id::text AS run_id, ref ->> 'backup_at' AS backup_at, report -> 'cancelled' AS cancelled FROM job_runs \
WHERE job = 'compliance.reerase' AND state <> 'succeeded' ORDER BY not_before LIMIT 1";
const RELEASE_SQL: &str = "\
UPDATE job_runs SET state = 'succeeded', finished_at = now(), report = $2::jsonb \
WHERE run_id = $1::uuid AND job = 'compliance.reerase' RETURNING 1 AS n";
/// `compliance_requests` has FORCE RLS. An approval and its job run are written together, so every
/// tenant with an active request shows up here even without a record in the erase log.
const TENANTS_SQL: &str = "\
SELECT id::text AS tenant_id FROM tenant_meta \
UNION SELECT (ref ->> 'tenant_id')::uuid::text FROM job_runs WHERE job = 'compliance.erase'";
const ACTIVE_SQL: &str = "\
SELECT request_id::text AS id, status, pass, report -> 'execution' -> 'deleted' AS deleted \
FROM compliance_requests WHERE status IN ('approved', 'running') ORDER BY approved_at, request_id FOR UPDATE";
const CANCEL_SQL: &str = "\
UPDATE compliance_requests SET status = 'cancelled', cancelled_by = 'backup-restore', finished_at = now(), \
principal_id = NULL WHERE request_id = $1::uuid";
const AUDIT_SQL: &str = "\
INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason) \
VALUES ($1::uuid, 'backup-restore', 'erasure.cancel', 'compliance_requests', $2, NULL)";
/// Kept on the pending gate, so a later attempt still reports what an earlier one cancelled.
const REMEMBER_SQL: &str = "\
UPDATE job_runs SET report = jsonb_set(report, '{cancelled}', \
COALESCE(report -> 'cancelled', '[]'::jsonb) || jsonb_build_array($2::text)) \
WHERE run_id = $1::uuid AND job = 'compliance.reerase' AND state <> 'succeeded' RETURNING 1 AS n";
const EXISTING_SQL: &str = "\
SELECT scope, subject_hash, status FROM compliance_requests WHERE request_id = $1::uuid FOR UPDATE";
const SUBJECT_SQL: &str = "SELECT compliance_erase_subject($1::uuid, $2) AS who";
const CONFLICTS_SQL: &str = "\
SELECT request_id::text AS id FROM compliance_requests \
WHERE request_id <> $1::uuid AND status IN ('approved', 'running') \
AND (scope = 'tenant' OR $2 = 'tenant' OR principal_id = $3) ORDER BY approved_at";
/// A later record that the backup caught active waits for its own turn.
const PARK_SQL: &str = "\
UPDATE compliance_requests SET status = 'failed', report = report || '{\"reerase\": \"parked\"}'::jsonb \
WHERE request_id = $1::uuid";
const DROP_RUNS_SQL: &str = "\
UPDATE job_runs SET state = 'cancelled', finished_at = now(), lease_until = NULL, lease_token = NULL \
WHERE job = 'compliance.erase' AND state IN ('queued', 'running') AND ref ->> 'request_id' = $1";
/// Keeps `shared_keys` and `shared_sessions`: they may be the only trace left of what a half-done run found.
const REGISTER_SQL: &str = "\
INSERT INTO compliance_requests (request_id, tenant_id, scope, principal_id, subject_hash, status, \
requested_by, approved_by, created_at, approved_at, execute_after) \
VALUES ($1::uuid, $2::uuid, $3, NULLIF($4, ''), $5, 'approved', 'backup-restore', 'backup-restore', \
$6::timestamptz, $6::timestamptz, $7::timestamptz) \
ON CONFLICT (request_id) DO UPDATE SET principal_id = EXCLUDED.principal_id, status = 'approved', \
approved_by = COALESCE(compliance_requests.approved_by, 'backup-restore'), cancelled_by = NULL, \
approved_at = EXCLUDED.approved_at, execute_after = EXCLUDED.execute_after, finished_at = NULL, \
verification = NULL, pass = 0, report = '{}', progress = '{}'";
const QUEUE_SQL: &str = "\
INSERT INTO job_runs (job, state, ref) \
VALUES ('compliance.erase', 'queued', jsonb_build_object('tenant_id', $1::text, 'request_id', $2::text)) \
RETURNING run_id::text AS run_id";
const STATUS_SQL: &str = "SELECT status FROM compliance_requests WHERE request_id = $1::uuid";

/// Whether a restore is still waiting for this.
pub fn pending<C: PgClient>(pg: &mut C) -> Result<bool> {
    Ok(!pg.query(PENDING_SQL, &[])?.is_empty())
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Summary {
    pub erased: Vec<String>,
    pub finished_before: Vec<String>,
    pub absent: Vec<String>,
    pub cancelled: Vec<String>,
}

enum Next {
    Run(String),
    Finished,
    Absent,
}

fn fail(why: String) -> StoreError {
    StoreError::QueryFailed(why)
}

fn register<C: PgClient>(pg: &mut C, r: &Record, later: &[Record]) -> Result<Next> {
    let id = json!(r.request_id);
    Ok(with_tenant_tx(pg, &r.tenant_id, |c| {
        c.query("SELECT pg_advisory_xact_lock(hashtextextended('aura:erase:' || $1::uuid::text, 0))", &[json!(r.tenant_id)])?;
        if let Some(row) = c.query(EXISTING_SQL, std::slice::from_ref(&id))?.first() {
            if row["scope"] != r.scope.as_str() || row["subject_hash"] != r.subject_hash.as_str() {
                return Err(fail(format!("reerase_mismatch:{}", r.request_id)));
            }
            if row["status"] == "finished" {
                return Ok(Next::Finished);
            }
        }
        let who = if r.scope == "tenant" {
            String::new()
        } else {
            let found = c.query(SUBJECT_SQL, &[id.clone(), json!(r.subject_hash)])?;
            match found.first().and_then(|f| f["who"].as_str()).filter(|w| !w.is_empty()) {
                Some(w) => w.to_string(),
                None => return Ok(Next::Absent),
            }
        };
        let conflicts = c.query(CONFLICTS_SQL, &[id.clone(), json!(r.scope), json!(who)])?;
        for other in conflicts.iter().filter_map(|o| o["id"].as_str()) {
            if !later.iter().any(|l| l.request_id == other) {
                return Err(fail(format!("reerase_conflict:{}:{other}", r.request_id)));
            }
            c.query(PARK_SQL, &[json!(other)])?;
            c.query(DROP_RUNS_SQL, &[json!(other)])?;
        }
        c.query(DROP_RUNS_SQL, std::slice::from_ref(&id))?;
        c.query(
            REGISTER_SQL,
            &[
                id.clone(),
                json!(r.tenant_id),
                json!(r.scope),
                json!(who),
                json!(r.subject_hash),
                json!(r.approved_at.to_rfc3339()),
                json!(r.execute_after.to_rfc3339()),
            ],
        )?;
        let run = c.query(QUEUE_SQL, &[json!(r.tenant_id), id])?;
        let run = run.first().and_then(|v| v["run_id"].as_str()).ok_or_else(|| fail("reerase_not_queued".into()))?;
        Ok(Next::Run(run.to_string()))
    })?)
}

/// Active requests of this tenant that the erase log does not know. One that already erased means a
/// record is missing, so it is never cancelled.
fn unlogged<C: PgClient>(c: &mut C, tenant: &str, logged: &BTreeSet<(&str, &str)>) -> std::result::Result<Vec<String>, StoreError> {
    let mut out = vec![];
    for row in c.query(ACTIVE_SQL, &[])? {
        let id = row["id"].as_str().ok_or_else(|| fail("reerase_request_invalid".into()))?;
        if logged.contains(&(tenant, id)) {
            continue;
        }
        let deleted = match &row["deleted"] {
            Value::Null => false,
            Value::Object(m) => !m.is_empty(),
            _ => true,
        };
        if row["status"] == "running" && (row["pass"].as_i64().unwrap_or(0) > 0 || deleted) {
            return Err(fail(format!("reerase_unlogged_erasure:{id}")));
        }
        out.push(id.to_string());
    }
    Ok(out)
}

/// A request the backup caught active may have been cancelled since: without a record it must not run.
fn cancel_unlogged<C: PgClient>(pg: &mut C, gate_id: &str, records: &[Record]) -> Result<Vec<String>> {
    let logged: BTreeSet<(&str, &str)> = records.iter().map(|r| (r.tenant_id.as_str(), r.request_id.as_str())).collect();
    let mut tenants: BTreeSet<String> = records.iter().map(|r| r.tenant_id.clone()).collect();
    for row in pg.query(TENANTS_SQL, &[])? {
        let tenant = row["tenant_id"].as_str().ok_or(EraseError::State("reerase_tenant_invalid"))?;
        tenants.insert(tenant.to_string());
    }
    // Look everywhere first: a missing record stops this before anything is cancelled.
    for tenant in &tenants {
        with_tenant_tx(pg, tenant, |c| unlogged(c, tenant, &logged))?;
    }
    let mut cancelled = vec![];
    for tenant in &tenants {
        cancelled.extend(with_tenant_tx(pg, tenant, |c| {
            let ids = unlogged(c, tenant, &logged)?;
            for id in &ids {
                c.query(CANCEL_SQL, &[json!(id)])?;
                c.query(DROP_RUNS_SQL, &[json!(id)])?;
                c.query(AUDIT_SQL, &[json!(tenant), json!(id)])?;
                if c.query(REMEMBER_SQL, &[json!(gate_id), json!(id)])?.len() != 1 {
                    return Err(fail("reerase_not_pending".into()));
                }
            }
            Ok(ids)
        })?);
    }
    Ok(cancelled)
}

fn status<C: PgClient>(pg: &mut C, r: &Record) -> Result<String> {
    let rows = with_tenant_tx(pg, &r.tenant_id, |c| c.query(STATUS_SQL, &[json!(r.request_id)]))?;
    Ok(rows.first().and_then(|v| v["status"].as_str()).unwrap_or("").to_string())
}

/// Erase everything again and only then release the restore.
pub fn reerase<C: PgClient, S: ArchiveStore, E: EventStore, K: SecretStore, L: EraseLog>(
    pg: &mut C,
    stores: (&S, &E, &K, &L),
    retention_days: i64,
) -> Result<Summary> {
    run(pg, stores.3, retention_days, |pg, run_id, at| process_run(pg, stores, run_id, at))
}

fn run<C: PgClient, L: EraseLog>(
    pg: &mut C,
    log: &L,
    retention_days: i64,
    mut step: impl FnMut(&mut C, &str, DateTime<Utc>) -> Result<Option<String>>,
) -> Result<Summary> {
    let gate = pg.query(PENDING_SQL, &[])?;
    let gate = gate.first().ok_or(EraseError::State("reerase_not_pending"))?;
    let gate_id = gate["run_id"].as_str().ok_or(EraseError::State("reerase_not_pending"))?.to_string();
    let backup_at = gate["backup_at"]
        .as_str()
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .ok_or(EraseError::State("reerase_backup_at_invalid"))?
        .with_timezone(&Utc);
    if Utc::now() - backup_at > Duration::days(retention_days) {
        return Err(EraseError::State("reerase_backup_older_than_erase_log"));
    }
    let mut records = log.read_all().map_err(EraseError::Log)?;
    records.sort_by(|a, b| {
        (&a.tenant_id, a.approved_at, &a.request_id).cmp(&(&b.tenant_id, b.approved_at, &b.request_id))
    });
    let mut sum = Summary::default();
    if let Some(before) = gate["cancelled"].as_array() {
        sum.cancelled.extend(before.iter().filter_map(Value::as_str).map(str::to_string));
    }
    sum.cancelled.extend(cancel_unlogged(pg, &gate_id, &records)?);
    for (i, r) in records.iter().enumerate() {
        let later: Vec<Record> = records[i + 1..].iter().take_while(|l| l.tenant_id == r.tenant_id).cloned().collect();
        match register(pg, r, &later)? {
            Next::Finished => sum.finished_before.push(r.request_id.clone()),
            Next::Absent => sum.absent.push(r.request_id.clone()),
            Next::Run(run_id) => {
                // Two passes. A failed pass is requeued for later, so the next step finds nothing due.
                for _ in 0..2 {
                    let Some(line) = step(pg, &run_id, backup_at)? else { break };
                    eprintln!("aura-compliance-erase reerase {line}");
                }
                if status(pg, r)? != "finished" {
                    return Err(EraseError::Log(format!("reerase_unfinished:{}", r.request_id)));
                }
                sum.erased.push(r.request_id.clone());
            }
        }
    }
    let report: Value = json!({
        "erased": sum.erased.len(), "finished_before": sum.finished_before.len(), "absent": sum.absent.len(),
        "cancelled": sum.cancelled,
    });
    if pg.query(RELEASE_SQL, &[json!(gate_id), report])?.len() != 1 {
        return Err(EraseError::State("reerase_not_released"));
    }
    Ok(sum)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::erase_log::fake::{record, Log};
    use crate::erase_log::subject_hash;
    use std::collections::BTreeMap;

    const T: &str = "11111111-1111-4111-8111-111111111111";
    const U: &str = "22222222-2222-4222-8222-222222222222";
    const A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const C: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    struct Pg {
        gate: Option<String>,
        released: bool,
        users: Vec<&'static str>,
        rows: BTreeMap<String, Value>,
        registered: Vec<Vec<Value>>,
        tenant: String,
        remembered: Vec<Value>,
        report: Value,
        audited: Vec<String>,
        dropped: Vec<String>,
    }
    impl Pg {
        fn new(users: &[&'static str]) -> Self {
            Self {
                gate: Some((Utc::now() - Duration::days(3)).to_rfc3339()),
                released: false,
                users: users.to_vec(),
                rows: BTreeMap::new(),
                registered: vec![],
                tenant: String::new(),
                remembered: vec![],
                report: Value::Null,
                audited: vec![],
                dropped: vec![],
            }
        }
        fn put(&mut self, r: &Record, status: &str, who: &str) {
            self.rows.insert(r.request_id.clone(), json!({"tenant": r.tenant_id, "scope": r.scope, "subject_hash": r.subject_hash, "status": status, "who": who, "pass": 0}));
        }
    }
    impl PgClient for Pg {
        fn query(&mut self, sql: &str, p: &[Value]) -> std::result::Result<Vec<Value>, StoreError> {
            let s = |i: usize| p[i].as_str().unwrap().to_string();
            Ok(match sql {
                PENDING_SQL => match (&self.gate, self.released) {
                    (Some(at), false) => vec![json!({"run_id": "gate", "backup_at": at, "cancelled": self.remembered})],
                    _ => vec![],
                },
                TENANTS_SQL => self.rows.values().map(|r| json!({"tenant_id": r["tenant"]})).collect(),
                ACTIVE_SQL => self
                    .rows
                    .iter()
                    .filter(|(_, r)| r["tenant"] == self.tenant.as_str())
                    .filter(|(_, r)| r["status"] == "approved" || r["status"] == "running")
                    .map(|(id, r)| json!({"id": id, "status": r["status"], "pass": r["pass"], "deleted": r["deleted"]}))
                    .collect(),
                CANCEL_SQL => {
                    let row = self.rows.get_mut(&s(0)).unwrap();
                    row["status"] = json!("cancelled");
                    row["who"] = Value::Null;
                    vec![]
                }
                AUDIT_SQL => {
                    assert_eq!(s(0), self.tenant);
                    self.audited.push(s(1));
                    vec![]
                }
                DROP_RUNS_SQL => {
                    self.dropped.push(s(0));
                    vec![]
                }
                REMEMBER_SQL => {
                    self.remembered.push(p[1].clone());
                    vec![json!({"n": 1})]
                }
                RELEASE_SQL => {
                    self.report = p[1].clone();
                    self.released = true;
                    vec![json!({"n": 1})]
                }
                EXISTING_SQL | STATUS_SQL => self.rows.get(&s(0)).cloned().into_iter().collect(),
                SUBJECT_SQL => {
                    let who = self.users.iter().find(|u| subject_hash(&s(0), u) == s(1));
                    vec![json!({"who": who})]
                }
                CONFLICTS_SQL => self
                    .rows
                    .iter()
                    .filter(|(_, r)| r["tenant"] == self.tenant.as_str())
                    .filter(|(id, r)| **id != s(0) && (r["status"] == "approved" || r["status"] == "running"))
                    .filter(|(_, r)| r["scope"] == "tenant" || s(1) == "tenant" || r["who"] == s(2).as_str())
                    .map(|(id, _)| json!({"id": id}))
                    .collect(),
                PARK_SQL => {
                    self.rows.get_mut(&s(0)).unwrap()["status"] = json!("failed");
                    vec![]
                }
                REGISTER_SQL => {
                    self.registered.push(p.to_vec());
                    self.rows.insert(s(0), json!({"tenant": p[1], "scope": p[2], "subject_hash": p[4], "status": "approved", "who": p[3], "pass": 0}));
                    vec![]
                }
                QUEUE_SQL => vec![json!({"run_id": p[1]})],
                _ => {
                    if sql.contains("app.tenant_id") {
                        self.tenant = s(0);
                    }
                    vec![]
                }
            })
        }
    }

    fn log(records: &[&Record]) -> Log {
        let l = Log::default();
        for r in records {
            l.append(r).unwrap();
        }
        l
    }
    fn finish(pg: &mut Pg, id: &str, _: DateTime<Utc>) -> Result<Option<String>> {
        let row = pg.rows.get_mut(id).unwrap();
        if row["status"] == "finished" {
            return Ok(None);
        }
        row["status"] = json!("finished");
        Ok(Some(id.into()))
    }

    #[test]
    fn matching_subjects_are_registered_with_the_original_times() {
        let (a, b) = (record(A, T, Some("alice"), 40), record(B, T, Some("carol"), 30));
        let mut pg = Pg::new(&["alice", "bob"]);
        let sum = run(&mut pg, &log(&[&a, &b]), 90, finish).unwrap();
        assert_eq!((sum.erased, sum.absent), (vec![A.to_string()], vec![B.to_string()]));
        assert_eq!(pg.registered.len(), 1);
        let p = &pg.registered[0];
        assert_eq!((&p[0], &p[1], &p[2], &p[3]), (&json!(A), &json!(T), &json!("user"), &json!("alice")));
        assert_eq!(p[5], json!(a.approved_at.to_rfc3339()));
        assert_eq!(p[6], json!(a.execute_after.to_rfc3339()));
        assert!(pg.released);
    }

    #[test]
    fn runs_in_approval_order_and_skips_finished() {
        let (late, early, done) = (record(A, T, None, 30), record(B, T, Some("alice"), 50), record(C, T, Some("bob"), 60));
        let mut pg = Pg::new(&["alice", "bob"]);
        pg.put(&done, "finished", "");
        // The backup caught the later tenant request active.
        pg.put(&late, "approved", "");
        let mut order = vec![];
        let sum = run(&mut pg, &log(&[&late, &early, &done]), 90, |pg, id, at| {
            let out = finish(pg, id, at)?;
            if out.is_some() {
                order.push(id.to_string());
            }
            Ok(out)
        })
        .unwrap();
        assert_eq!(order, vec![B, A]);
        assert_eq!(sum.finished_before, vec![C]);
    }

    #[test]
    fn failures_keep_the_restore_closed() {
        let a = record(A, T, Some("alice"), 40);
        let l = log(&[&a]);
        l.down.set(true);
        let mut pg = Pg::new(&["alice"]);
        assert!(matches!(run(&mut pg, &l, 90, finish), Err(EraseError::Log(_))));
        assert!(!pg.released && pg.registered.is_empty());

        l.down.set(false);
        let err = run(&mut pg, &l, 90, |_, _, _| Ok(None)).unwrap_err();
        assert!(err.to_string().contains("reerase_unfinished"));
        assert!(!pg.released);

        // An earlier record whose subject is gone stays active in the restored database.
        let mut pg = Pg::new(&["alice"]);
        let gone = record(B, T, Some("carol"), 50);
        pg.put(&gone, "approved", "carol");
        let both = log(&[&gone, &record(C, T, None, 40)]);
        assert!(run(&mut pg, &both, 90, finish).unwrap_err().to_string().contains("reerase_conflict"));
        assert!(!pg.released);

        let mut pg = Pg::new(&["alice"]);
        pg.gate = Some((Utc::now() - Duration::days(91)).to_rfc3339());
        assert!(run(&mut pg, &l, 90, finish).is_err());
        pg.gate = None;
        assert!(run(&mut pg, &l, 90, finish).is_err());
    }

    #[test]
    fn unlogged_active_requests_of_every_tenant_are_cancelled() {
        let logged = record(A, T, Some("alice"), 40);
        for (other, who) in [(record(B, T, Some("bob"), 30), "bob"), (record(B, T, None, 30), "")] {
            let mut pg = Pg::new(&["alice", "bob"]);
            pg.put(&logged, "approved", "alice");
            pg.put(&other, "approved", who);
            pg.put(&record(C, U, Some("bob"), 30), "running", "bob");
            let sum = run(&mut pg, &log(&[&logged]), 90, |pg, id, at| {
                assert_eq!(pg.rows[B]["status"], "cancelled", "cancelled before re-erasing");
                finish(pg, id, at)
            })
            .unwrap();
            assert_eq!(sum.erased, vec![A]);
            assert_eq!(sum.cancelled, vec![B, C]);
            assert_eq!(pg.report["cancelled"], json!([B, C]));
            assert_eq!(pg.audited, vec![B, C]);
            assert!(pg.dropped.iter().any(|d| d == B) && pg.dropped.iter().any(|d| d == C));
            assert_eq!(pg.rows[C]["who"], Value::Null);
        }
    }

    #[test]
    fn cancelled_requests_survive_a_failed_attempt() {
        let a = record(A, T, Some("alice"), 40);
        let mut pg = Pg::new(&["alice"]);
        pg.put(&record(B, U, Some("bob"), 30), "approved", "bob");
        let l = log(&[&a]);
        assert!(run(&mut pg, &l, 90, |_, _, _| Ok(None)).is_err());
        let sum = run(&mut pg, &l, 90, finish).unwrap();
        assert_eq!(sum.cancelled, vec![B]);
        assert_eq!(pg.report["cancelled"], json!([B]));
        assert_eq!(pg.audited, vec![B]);
    }

    #[test]
    fn an_unlogged_request_that_already_erased_keeps_the_restore_closed() {
        for (key, value) in [("pass", json!(1)), ("deleted", json!({"files": 1}))] {
            let mut pg = Pg::new(&[]);
            pg.put(&record(A, T, Some("alice"), 40), "approved", "alice");
            pg.put(&record(B, U, Some("bob"), 30), "running", "bob");
            pg.rows.get_mut(B).unwrap()[key] = value;
            let err = run(&mut pg, &log(&[]), 90, finish).unwrap_err();
            assert!(err.to_string().contains(&format!("reerase_unlogged_erasure:{B}")), "{err}");
            assert!(!pg.released);
            assert_eq!(pg.rows[A]["status"], "approved");
            assert_eq!(pg.rows[B]["status"], "running");
        }
    }
}
