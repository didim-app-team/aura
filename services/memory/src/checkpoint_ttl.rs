//! Expire `agent_checkpoints` after 14 days and the participant ledger after 97 days.
//! Same daily job as monthly partition DROP (`memory.ttl`). Counts only in the report.

use crate::store::{with_tenant_tx, PgClient, StoreError};
use crate::ttl::LOCK_TIMEOUT_SQL;
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::time::Instant;

pub const CHECKPOINT_HOT_DAYS: i64 = 14;
pub const LEDGER_HOT_DAYS: i64 = 97;
pub const BATCH: i64 = 1000;
/// Leave room under the CronJob `activeDeadlineSeconds: 600`.
pub const BUDGET_SECS: u64 = 480;

const POLICY: &str = "((tenant_id)::text = current_setting('app.tenant_id'::text, true))";

const PREFLIGHT_SQL: &str = "\
SELECT to_regclass('public.agent_checkpoint_tenants') IS NOT NULL \
   AND to_regclass('public.agent_checkpoint_participants') IS NOT NULL \
   AND EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid \
                WHERE c.relname = 'agent_checkpoints' AND t.tgname = 'agent_checkpoints_note_tenant' \
                  AND NOT t.tgisinternal) AS present, \
 (SELECT c.relowner = current_user::regrole AND c.relrowsecurity AND c.relforcerowsecurity \
    FROM pg_class c WHERE c.oid = 'public.agent_checkpoints'::regclass) AS owner_forced, \
 (SELECT count(*) = 1 AND bool_and(p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}' \
    AND pg_get_expr(p.polqual, p.polrelid) = $1) \
    FROM pg_policy p WHERE p.polrelid = 'public.agent_checkpoints'::regclass) AS policy_ok, \
 (SELECT c.relrowsecurity AND c.relforcerowsecurity \
    FROM pg_class c WHERE c.oid = 'public.agent_checkpoint_participants'::regclass) AS ledger_forced, \
 (SELECT count(*) = 1 AND bool_and(p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}' \
    AND pg_get_expr(p.polqual, p.polrelid) = $1) \
    FROM pg_policy p WHERE p.polrelid = 'public.agent_checkpoint_participants'::regclass) AS ledger_policy_ok";

const TENANTS_SQL: &str =
    "SELECT tenant_id::text AS tenant_id FROM agent_checkpoint_tenants ORDER BY 1";

const REERASE_SQL: &str =
    "SELECT 1 AS n FROM job_runs WHERE job = 'compliance.reerase' AND state <> 'succeeded' LIMIT 1";

const ERASE_BUSY_SQL: &str =
    "SELECT 1 AS n FROM compliance_requests WHERE status IN ('approved', 'running') LIMIT 1";

const LOCK_ERASE_SQL: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('aura:erase:' || $1, 0))";

const VISIBLE_SQL: &str = "\
SELECT current_setting('app.tenant_id', true) AS tenant, \
 (NOT row_security_active('agent_checkpoints'::regclass) OR ( \
    SELECT count(*) = 1 AND bool_and(p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}' \
      AND pg_get_expr(p.polqual, p.polrelid) = $1) \
    FROM pg_policy p WHERE p.polrelid = 'agent_checkpoints'::regclass)) \
 AND (NOT row_security_active('agent_checkpoint_participants'::regclass) OR ( \
    SELECT count(*) = 1 AND bool_and(p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}' \
      AND pg_get_expr(p.polqual, p.polrelid) = $1) \
    FROM pg_policy p WHERE p.polrelid = 'agent_checkpoint_participants'::regclass)) AS visible";

const COUNT_EXPIRED_SQL: &str =
    "SELECT count(*) AS n FROM agent_checkpoints WHERE created_at < $1::timestamptz";

const COUNT_LEDGER_SQL: &str =
    "SELECT count(*) AS n FROM agent_checkpoint_participants WHERE last_seen_at < $1::timestamptz";

const PICK_SQL: &str = "\
SELECT id::text AS id FROM agent_checkpoints \
 WHERE created_at < $1::timestamptz ORDER BY created_at, id LIMIT $2::bigint";

const LEDGER_UPSERT_SQL: &str = "\
INSERT INTO agent_checkpoint_participants \
  (tenant_id, session_id, principal_id, first_seen_at, last_seen_at) \
SELECT c.tenant_id, c.session_id, c.principal_id, \
       min(memory_source_time(c.run_id, c.created_at)), \
       max(memory_source_time(c.run_id, c.created_at)) \
  FROM agent_checkpoints c \
 WHERE c.id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) \
   AND NOT EXISTS (SELECT 1 FROM memory_chat_sessions s \
                    WHERE s.session_id = c.session_id AND s.principal_id = c.principal_id) \
   AND NOT EXISTS (SELECT 1 FROM memory_chat_messages m \
                    WHERE m.session_id = c.session_id AND m.principal_id = c.principal_id) \
 GROUP BY c.tenant_id, c.session_id, c.principal_id \
ON CONFLICT (tenant_id, session_id, principal_id) DO UPDATE SET \
  first_seen_at = LEAST(agent_checkpoint_participants.first_seen_at, EXCLUDED.first_seen_at), \
  last_seen_at = GREATEST(agent_checkpoint_participants.last_seen_at, EXCLUDED.last_seen_at)";

const DELETE_PICKED_SQL: &str = "\
DELETE FROM agent_checkpoints \
 WHERE id::text IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING 1 AS n";

const DELETE_LEDGER_SQL: &str = "\
DELETE FROM agent_checkpoint_participants \
 WHERE last_seen_at < $1::timestamptz \
   AND (tenant_id, session_id, principal_id) IN ( \
     SELECT tenant_id, session_id, principal_id FROM agent_checkpoint_participants \
      WHERE last_seen_at < $1::timestamptz LIMIT $2::bigint) \
 RETURNING 1 AS n";

#[derive(Debug, Default, PartialEq, Eq)]
pub struct CheckpointReport {
    pub deleted: i64,
    pub would_delete: i64,
    pub ledger_deleted: i64,
    pub ledger_would_delete: i64,
    pub deferred_tenants: i64,
    pub incomplete: bool,
    pub failed: Vec<Value>,
}

impl CheckpointReport {
    pub fn to_json(&self) -> Value {
        json!({
            "deleted": self.deleted,
            "would_delete": self.would_delete,
            "ledger_deleted": self.ledger_deleted,
            "ledger_would_delete": self.ledger_would_delete,
            "deferred_tenants": self.deferred_tenants,
            "incomplete": self.incomplete,
            "failed": self.failed,
        })
    }
}

fn n(rows: &[Value]) -> i64 {
    rows.first().and_then(|r| r.get("n")).and_then(Value::as_i64).unwrap_or(0)
}

fn fail(report: &mut CheckpointReport, error: impl Into<String>) {
    report.failed.push(json!({"error": error.into()}));
}

fn preflight<C: PgClient>(client: &mut C) -> Result<(), StoreError> {
    let rows = client.query(PREFLIGHT_SQL, &[json!(POLICY)])?;
    let row = rows
        .first()
        .ok_or_else(|| StoreError::QueryFailed("checkpoint_preflight_missing".into()))?;
    if row.get("present") != Some(&json!(true)) {
        return Err(StoreError::QueryFailed("checkpoint_schema_missing".into()));
    }
    if row.get("owner_forced") != Some(&json!(true)) {
        return Err(StoreError::QueryFailed("checkpoint_owner_or_rls".into()));
    }
    if row.get("policy_ok") != Some(&json!(true)) || row.get("ledger_policy_ok") != Some(&json!(true))
    {
        return Err(StoreError::QueryFailed("rls_policy_unexpected".into()));
    }
    if row.get("ledger_forced") != Some(&json!(true)) {
        return Err(StoreError::QueryFailed("ledger_rls".into()));
    }
    Ok(())
}

fn visible<C: PgClient>(client: &mut C, tenant: &str) -> Result<(), StoreError> {
    let rows = client.query(VISIBLE_SQL, &[json!(POLICY)])?;
    let row = rows
        .first()
        .ok_or_else(|| StoreError::QueryFailed("checkpoint_visible_missing".into()))?;
    if row.get("tenant").and_then(Value::as_str) != Some(tenant) {
        return Err(StoreError::QueryFailed("tenant_guc_mismatch".into()));
    }
    if row.get("visible") != Some(&json!(true)) {
        return Err(StoreError::QueryFailed("checkpoint_rows_hidden".into()));
    }
    Ok(())
}

/// One pass over every tenant that has written a checkpoint.
pub fn run_checkpoint_ttl<C: PgClient>(
    client: &mut C,
    now: DateTime<Utc>,
    dry_run: bool,
) -> Result<CheckpointReport, StoreError> {
    run_checkpoint_ttl_until(
        client,
        now,
        dry_run,
        Instant::now() + std::time::Duration::from_secs(BUDGET_SECS),
    )
}

pub fn run_checkpoint_ttl_until<C: PgClient>(
    client: &mut C,
    now: DateTime<Utc>,
    dry_run: bool,
    deadline: Instant,
) -> Result<CheckpointReport, StoreError> {
    let mut report = CheckpointReport::default();
    if let Err(e) = preflight(client) {
        fail(&mut report, e.to_string());
        return Ok(report);
    }
    if !client.query(REERASE_SQL, &[])?.is_empty() {
        fail(&mut report, "reerase_pending");
        return Ok(report);
    }
    let tenants = client.query(TENANTS_SQL, &[])?;
    let ckpt_cut = (now - Duration::days(CHECKPOINT_HOT_DAYS)).to_rfc3339();
    let ledg_cut = (now - Duration::days(LEDGER_HOT_DAYS)).to_rfc3339();
    for row in tenants {
        if Instant::now() >= deadline {
            report.incomplete = true;
            break;
        }
        let tenant = row
            .get("tenant_id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if tenant.is_empty() {
            fail(&mut report, "tenant_id_missing");
            continue;
        }
        match sweep_tenant(
            client,
            &tenant,
            &ckpt_cut,
            &ledg_cut,
            dry_run,
            deadline,
            &mut report,
        ) {
            Ok(Sweep::Deferred) => report.deferred_tenants += 1,
            Ok(Sweep::Done) => {}
            Ok(Sweep::Incomplete) => {
                report.incomplete = true;
                break;
            }
            Err(e) => fail(&mut report, e.to_string()),
        }
    }
    Ok(report)
}

enum Sweep {
    Done,
    Deferred,
    Incomplete,
}

fn sweep_tenant<C: PgClient>(
    client: &mut C,
    tenant: &str,
    ckpt_cut: &str,
    ledg_cut: &str,
    dry_run: bool,
    deadline: Instant,
    report: &mut CheckpointReport,
) -> Result<Sweep, StoreError> {
    if dry_run {
        return with_tenant_tx(client, tenant, |c| {
            visible(c, tenant)?;
            report.would_delete += n(&c.query(COUNT_EXPIRED_SQL, &[json!(ckpt_cut)])?);
            report.ledger_would_delete += n(&c.query(COUNT_LEDGER_SQL, &[json!(ledg_cut)])?);
            Ok(Sweep::Done)
        });
    }
    loop {
        if Instant::now() >= deadline {
            return Ok(Sweep::Incomplete);
        }
        let outcome = with_tenant_tx(client, tenant, |c| {
            c.query(LOCK_TIMEOUT_SQL, &[])?;
            visible(c, tenant)?;
            if let Err(e) = c.query(LOCK_ERASE_SQL, &[json!(tenant)]) {
                let msg = e.to_string();
                if msg.contains("lock timeout")
                    || msg.contains("canceling statement due to lock timeout")
                {
                    return Ok(Sweep::Deferred);
                }
                return Err(e);
            }
            if !c.query(ERASE_BUSY_SQL, &[])?.is_empty() {
                return Ok(Sweep::Deferred);
            }
            let ids: Vec<String> = c
                .query(PICK_SQL, &[json!(ckpt_cut), json!(BATCH)])?
                .iter()
                .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string))
                .collect();
            if !ids.is_empty() {
                c.query(LEDGER_UPSERT_SQL, &[json!(ids)])?;
                report.deleted += c.query(DELETE_PICKED_SQL, &[json!(ids)])?.len() as i64;
                // Keep going so a short last batch still expires the ledger in a later transaction.
                return Ok(Sweep::Incomplete);
            }
            let gone = c
                .query(DELETE_LEDGER_SQL, &[json!(ledg_cut), json!(BATCH)])?
                .len() as i64;
            report.ledger_deleted += gone;
            Ok(if gone == BATCH {
                Sweep::Incomplete
            } else {
                Sweep::Done
            })
        })?;
        match outcome {
            Sweep::Incomplete => continue,
            other => return Ok(other),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::PgClient;

    #[derive(Default)]
    struct Fake {
        present: bool,
        owner_forced: bool,
        policy_ok: bool,
        ledger_forced: bool,
        ledger_policy_ok: bool,
        reerase: bool,
        tenants: Vec<String>,
        expired: i64,
        ledger: i64,
        busy: bool,
        calls: Vec<String>,
        tenant: String,
    }

    impl Fake {
        fn ready() -> Self {
            Self {
                present: true,
                owner_forced: true,
                policy_ok: true,
                ledger_forced: true,
                ledger_policy_ok: true,
                tenants: vec!["11111111-1111-1111-1111-111111111111".into()],
                expired: 2,
                ledger: 1,
                ..Self::default()
            }
        }
    }

    impl PgClient for Fake {
        fn query(&mut self, sql: &str, p: &[Value]) -> Result<Vec<Value>, StoreError> {
            self.calls.push(sql.to_string());
            if sql == PREFLIGHT_SQL {
                return Ok(vec![json!({
                    "present": self.present,
                    "owner_forced": self.owner_forced,
                    "policy_ok": self.policy_ok,
                    "ledger_forced": self.ledger_forced,
                    "ledger_policy_ok": self.ledger_policy_ok,
                })]);
            }
            if sql == REERASE_SQL {
                return Ok(if self.reerase { vec![json!({"n": 1})] } else { vec![] });
            }
            if sql == TENANTS_SQL {
                return Ok(self
                    .tenants
                    .iter()
                    .map(|t| json!({"tenant_id": t}))
                    .collect());
            }
            if sql.contains("set_config") {
                self.tenant = p.first().and_then(Value::as_str).unwrap_or("").to_string();
                return Ok(vec![]);
            }
            if sql == VISIBLE_SQL {
                return Ok(vec![json!({"tenant": self.tenant, "visible": true})]);
            }
            if sql == COUNT_EXPIRED_SQL {
                return Ok(vec![json!({"n": self.expired})]);
            }
            if sql == COUNT_LEDGER_SQL {
                return Ok(vec![json!({"n": self.ledger})]);
            }
            if sql == ERASE_BUSY_SQL {
                return Ok(if self.busy { vec![json!({"n": 1})] } else { vec![] });
            }
            if sql == PICK_SQL {
                let n = self.expired.min(BATCH);
                self.expired -= n;
                return Ok((0..n).map(|i| json!({"id": format!("id-{i}")})).collect());
            }
            if sql == DELETE_PICKED_SQL {
                let ids = p[0].as_array().map(|a| a.len()).unwrap_or(0);
                return Ok((0..ids).map(|_| json!({"n": 1})).collect());
            }
            if sql == DELETE_LEDGER_SQL {
                let n = self.ledger.min(BATCH);
                self.ledger -= n;
                return Ok((0..n).map(|_| json!({"n": 1})).collect());
            }
            Ok(vec![])
        }
    }

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    #[test]
    fn windows_match_the_decision() {
        assert_eq!(CHECKPOINT_HOT_DAYS, 14);
        assert_eq!(LEDGER_HOT_DAYS, 97);
        assert_eq!(BATCH, 1000);
    }

    #[test]
    fn report_has_counts_only() {
        let r = CheckpointReport {
            deleted: 2,
            ledger_deleted: 1,
            ..CheckpointReport::default()
        };
        let v = r.to_json();
        assert_eq!(v["deleted"], 2);
        assert!(v.get("principal_id").is_none() && v.get("state").is_none());
        let text = v.to_string();
        assert!(!text.contains("principal") && !text.contains("output"));
    }

    #[test]
    fn missing_schema_is_a_failure_not_empty_success() {
        let mut c = Fake::ready();
        c.present = false;
        let r = run_checkpoint_ttl(&mut c, at("2026-12-30T00:00:00Z"), false).unwrap();
        assert!(r.failed[0]["error"].as_str().unwrap().contains("checkpoint_schema_missing"));
        assert_eq!(r.deleted, 0);
        assert!(c.calls.iter().all(|s| s != DELETE_PICKED_SQL));
    }

    #[test]
    fn unexpected_policy_fails() {
        let mut c = Fake::ready();
        c.policy_ok = false;
        let r = run_checkpoint_ttl(&mut c, at("2026-12-30T00:00:00Z"), false).unwrap();
        assert!(r.failed[0]["error"].as_str().unwrap().contains("rls_policy_unexpected"));
    }

    #[test]
    fn reerase_pending_blocks_expiry() {
        let mut c = Fake::ready();
        c.reerase = true;
        let r = run_checkpoint_ttl(&mut c, at("2026-12-30T00:00:00Z"), false).unwrap();
        assert_eq!(r.failed[0]["error"], "reerase_pending");
        assert!(c.calls.iter().all(|s| s != DELETE_PICKED_SQL && s != DELETE_LEDGER_SQL));
    }

    #[test]
    fn dry_run_counts_without_deleting() {
        let mut c = Fake::ready();
        let r = run_checkpoint_ttl(&mut c, at("2026-12-30T00:00:00Z"), true).unwrap();
        assert_eq!((r.would_delete, r.ledger_would_delete, r.deleted), (2, 1, 0));
        assert!(c.calls.iter().all(|s| !s.starts_with("DELETE")));
        assert!(r.failed.is_empty());
    }

    #[test]
    fn deletes_expired_rows_and_old_ledger() {
        let mut c = Fake::ready();
        let r = run_checkpoint_ttl(&mut c, at("2026-12-30T00:00:00Z"), false).unwrap();
        assert_eq!((r.deleted, r.ledger_deleted), (2, 1));
        assert!(r.failed.is_empty() && !r.incomplete);
        assert!(c.calls.iter().any(|s| s == LEDGER_UPSERT_SQL));
    }

    #[test]
    fn approved_erase_defers_the_tenant() {
        let mut c = Fake::ready();
        c.busy = true;
        let r = run_checkpoint_ttl(&mut c, at("2026-12-30T00:00:00Z"), false).unwrap();
        assert_eq!(r.deferred_tenants, 1);
        assert_eq!(r.deleted, 0);
        assert!(c.calls.iter().all(|s| s != DELETE_PICKED_SQL));
    }
}
