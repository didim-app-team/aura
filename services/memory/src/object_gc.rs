//! Orphan `refs/` object GC (deploy/docs/object-store-orphan-gc.md · content-object-lifecycle.md).
//!
//! Delete only when: key is under `tenants/{tenant}/refs/`, LastModified is older than the grace,
//! PG answered — under that tenant's GUC — that nothing references it, and the object is still the
//! one that was judged. Any doubt keeps the object.
//!
//! claim (key locks → re-check references → `pending` row, commit) → conditional S3 delete → `deleted`.
//! From the claim on, the DB guard rejects new references to the key, so the S3 call cannot race one.

use crate::store::{with_tenant_tx, PgClient, StoreError};
use aura_s3::{Object, Page, S3Client, S3Error};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const BUCKET: &str = "aura-content";
pub const GRACE_DAYS: i64 = 90;
/// New claims per tenant and UTC day, however often the job runs.
pub const MAX_DELETES_PER_TENANT_PER_DAY: usize = 100;

/// Which of the keys (`$1` = JSON array) are still referenced, plus two proofs that the answer can
/// be trusted. Under FORCE RLS hidden rows look like "not referenced":
/// `tenant` — the GUC really is this tenant; `visible` — on every table read here RLS is either off
/// for this role or exactly the one known tenant policy. Compared literally: a policy that merely
/// contains the tenant check can still hide rows (`… AND memory_type <> 'semantic'`).
pub const LIVE_REFS_SQL: &str = "\
WITH k AS (SELECT jsonb_array_elements_text($1::jsonb) AS key) \
SELECT current_setting('app.tenant_id', true) AS tenant, \
(SELECT count(*) = 4 AND bool_and(NOT row_security_active(c.oid) OR ( \
  SELECT count(*) = 1 AND bool_and(p.polpermissive AND p.polcmd = '*' AND p.polroles = '{0}' \
    AND pg_get_expr(p.polqual, p.polrelid) = \
      '((tenant_id)::text = current_setting(''app.tenant_id''::text, true))') \
  FROM pg_policy p WHERE p.polrelid = c.oid)) \
 FROM pg_class c WHERE c.oid IN ('memory_items'::regclass, 'memory_audit'::regclass, \
  'agent_checkpoints'::regclass, 'memory_content_refs'::regclass)) AS visible, \
COALESCE((SELECT jsonb_agg(l.key) FROM (\
  SELECT k.key FROM k JOIN memory_items m ON m.metadata #>> '{content_ref,key}' = k.key \
  UNION SELECT k.key FROM k JOIN memory_audit a ON a.detail #>> '{content_ref,key}' = k.key \
  UNION SELECT k.key FROM k JOIN agent_checkpoints c \
    ON regexp_replace(c.content_ref, '^s3://[^/]+/', '') = k.key \
  UNION SELECT k.key FROM k JOIN memory_content_refs r ON r.object_key = k.key\
) l), '[]'::jsonb) AS live";

/// Unfinished deletions of earlier runs, and today's claims for the daily cap.
/// Rows of compliance.erase are its own: it retries them itself and has no cap.
pub const STATE_SQL: &str = "\
SELECT (SELECT count(*) FROM memory_object_deletions \
  WHERE reason = 'gc' AND claimed_at >= $1::timestamptz) AS today, \
COALESCE((SELECT jsonb_agg(jsonb_build_object('key', object_key, 'etag', etag, \
  'last_modified', last_modified)) FROM memory_object_deletions \
  WHERE reason = 'gc' AND state = 'pending'), '[]'::jsonb) AS pending";

/// Conflicts with the shared lock of `memory_guard_content_ref()`; sorted so two GC runs cannot deadlock.
pub const LOCK_KEYS_SQL: &str = "\
SELECT pg_advisory_xact_lock(memory_object_lock_id(s.key)) FROM (\
SELECT jsonb_array_elements_text($1::jsonb) AS key ORDER BY 1) s";

pub const CLAIM_SQL: &str = "\
INSERT INTO memory_object_deletions (tenant_id, object_key, state, etag, last_modified, claimed_at) \
SELECT $1::uuid, o->>'key', 'pending', o->>'etag', (o->>'last_modified')::timestamptz, $3::timestamptz \
FROM jsonb_array_elements($2::jsonb) o \
ON CONFLICT (tenant_id, object_key) DO UPDATE SET state = 'pending', etag = EXCLUDED.etag, \
last_modified = EXCLUDED.last_modified, claimed_at = EXCLUDED.claimed_at, deleted_at = NULL";

pub const MARK_DELETED_SQL: &str = "\
UPDATE memory_object_deletions SET state = 'deleted', deleted_at = now() \
WHERE state = 'pending' AND object_key IN (SELECT jsonb_array_elements_text($1::jsonb))";

/// The object was replaced after it was judged: the new one starts its own life.
pub const RELEASE_SQL: &str = "\
DELETE FROM memory_object_deletions \
WHERE state = 'pending' AND object_key IN (SELECT jsonb_array_elements_text($1::jsonb))";

const LOCK_TIMEOUT_SQL: &str = "SET LOCAL lock_timeout = '5s'";

/// The S3 operations GC needs (fake in tests).
pub trait ObjectStore {
    fn list(
        &self,
        prefix: &str,
        delimiter: Option<&str>,
        token: Option<&str>,
    ) -> Result<Page, S3Error>;
    fn head(&self, key: &str) -> Result<Option<Object>, S3Error>;
    /// Must not delete an object whose ETag differs (412).
    fn delete_if_match(&self, key: &str, etag: &str) -> Result<(), S3Error>;
}

impl ObjectStore for S3Client {
    fn list(
        &self,
        prefix: &str,
        delimiter: Option<&str>,
        token: Option<&str>,
    ) -> Result<Page, S3Error> {
        S3Client::list(self, prefix, delimiter, token)
    }
    fn head(&self, key: &str) -> Result<Option<Object>, S3Error> {
        S3Client::head(self, key)
    }
    fn delete_if_match(&self, key: &str, etag: &str) -> Result<(), S3Error> {
        S3Client::delete_if_match(self, key, etag)
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct TenantReport {
    pub tenant_id: String,
    pub scanned: usize,
    pub live: usize,
    /// Dry run: what a real run would delete.
    pub deleted: Vec<String>,
    /// Changed after it was judged, so it was kept.
    pub replaced: usize,
    /// Hit the daily cap; the rest waits for the next UTC day.
    pub capped: bool,
    pub errors: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub dry_run: bool,
    pub tenants: Vec<TenantReport>,
}

impl Report {
    pub fn failed(&self) -> bool {
        self.tenants.iter().any(|t| !t.errors.is_empty())
    }

    /// Counts only: key lists would outgrow a NATS message with many tenants.
    pub fn to_json(&self) -> Value {
        let sum = |f: fn(&TenantReport) -> usize| self.tenants.iter().map(f).sum::<usize>();
        let deleted = sum(|t| t.deleted.len());
        json!({
            "dry_run": self.dry_run,
            "tenants": self.tenants.len(),
            "scanned": sum(|t| t.scanned),
            "skipped": sum(|t| t.live),
            "deleted": if self.dry_run { 0 } else { deleted },
            "would_delete": if self.dry_run { deleted } else { 0 },
            "replaced": sum(|t| t.replaced),
            "capped_tenants": self.tenants.iter().filter(|t| t.capped)
                .map(|t| t.tenant_id.as_str()).collect::<Vec<_>>(),
            "failed": self.tenants.iter().filter(|t| !t.errors.is_empty())
                .map(|t| json!({
                    "tenant_id": t.tenant_id,
                    "count": t.errors.len(),
                    "error": t.errors[0],
                })).collect::<Vec<_>>(),
        })
    }
}

fn bad(m: &str) -> StoreError {
    StoreError::QueryFailed(m.to_string())
}

fn ts(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn object_json(o: &Object) -> Value {
    json!({"key": o.key, "etag": o.etag, "last_modified": ts(o.last_modified)})
}

/// Tenants come from the bucket, so objects of tenants missing in `tenant_meta` are covered too.
pub fn list_tenants<S: ObjectStore>(s3: &S) -> Result<Vec<String>, S3Error> {
    let mut out = Vec::new();
    let mut token = None;
    loop {
        let page = s3.list("tenants/", Some("/"), token.as_deref())?;
        out.extend(page.prefixes.iter().filter_map(|p| {
            let id = p.strip_prefix("tenants/")?.strip_suffix('/')?;
            // Canonical spelling only: PG prints the GUC and keys in this form.
            let canonical = uuid::Uuid::parse_str(id).ok()?.to_string();
            (canonical == id).then_some(canonical)
        }));
        token = page.next;
        if token.is_none() {
            return Ok(out);
        }
    }
}

/// Runs inside the caller's tenant transaction.
pub fn live_refs<C: PgClient>(
    pg: &mut C,
    tenant: &str,
    keys: &[String],
) -> Result<HashSet<String>, StoreError> {
    let rows = pg.query(LIVE_REFS_SQL, &[json!(keys)])?;
    let row = rows.first().ok_or_else(|| bad("live_refs_no_answer"))?;
    if row.get("tenant").and_then(Value::as_str) != Some(tenant) {
        return Err(bad("live_refs_tenant_guc_mismatch"));
    }
    if row.get("visible").and_then(Value::as_bool) != Some(true) {
        return Err(bad("live_refs_rls_policy_unexpected"));
    }
    row.get("live")
        .and_then(Value::as_array)
        .ok_or_else(|| bad("live_refs_no_answer"))?
        .iter()
        .map(|v| v.as_str().map(str::to_string).ok_or_else(|| bad("live_refs_invalid")))
        .collect()
}

fn load_state<C: PgClient>(
    pg: &mut C,
    tenant: &str,
    now: DateTime<Utc>,
) -> Result<(usize, Vec<Object>), StoreError> {
    let day = now.date_naive().and_time(chrono::NaiveTime::MIN).and_utc();
    let rows = with_tenant_tx(pg, tenant, |c| c.query(STATE_SQL, &[json!(ts(day))]))?;
    let row = rows.first().ok_or_else(|| bad("deletion_state_no_answer"))?;
    let today = row
        .get("today")
        .and_then(Value::as_u64)
        .ok_or_else(|| bad("deletion_state_invalid"))?;
    let pending = row
        .get("pending")
        .and_then(Value::as_array)
        .ok_or_else(|| bad("deletion_state_invalid"))?
        .iter()
        .map(|o| {
            let text = |k: &str| o.get(k).and_then(Value::as_str);
            Some(Object {
                key: text("key")?.to_string(),
                etag: text("etag")?.to_string(),
                last_modified: DateTime::parse_from_rfc3339(text("last_modified")?)
                    .ok()?
                    .with_timezone(&Utc),
            })
        })
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| bad("deletion_state_invalid"))?;
    Ok((today as usize, pending))
}

/// Lock the keys, check references again and commit `pending` rows for the ones still unreferenced.
fn claim<C: PgClient>(
    pg: &mut C,
    tenant: &str,
    objects: Vec<Object>,
    now: DateTime<Utc>,
) -> Result<Vec<Object>, StoreError> {
    with_tenant_tx(pg, tenant, |c| {
        c.query(LOCK_TIMEOUT_SQL, &[])?;
        let keys: Vec<String> = objects.iter().map(|o| o.key.clone()).collect();
        c.query(LOCK_KEYS_SQL, &[json!(keys)])?;
        let live = live_refs(c, tenant, &keys)?;
        let claimed: Vec<Object> = objects
            .into_iter()
            .filter(|o| !live.contains(&o.key))
            .collect();
        if !claimed.is_empty() {
            let rows: Vec<Value> = claimed.iter().map(object_json).collect();
            c.query(CLAIM_SQL, &[json!(tenant), json!(rows), json!(ts(now))])?;
        }
        Ok(claimed)
    })
}

/// Delete claimed objects. A failure leaves the row `pending`; the next run finishes it.
fn delete_claimed<C: PgClient, S: ObjectStore>(
    pg: &mut C,
    s3: &S,
    claimed: Vec<Object>,
    report: &mut TenantReport,
) -> Result<(), StoreError> {
    let (mut gone, mut replaced) = (Vec::new(), Vec::new());
    for o in claimed {
        let outcome = s3.head(&o.key).and_then(|now| match now {
            None => Ok(true),
            // HEAD has second precision.
            Some(n) if n.etag != o.etag || n.last_modified.timestamp() != o.last_modified.timestamp() => {
                Ok(false)
            }
            Some(_) => match s3.delete_if_match(&o.key, &o.etag) {
                Ok(()) => Ok(true),
                Err(S3Error::Status(412)) => Ok(false),
                Err(e) => Err(e),
            },
        });
        match outcome {
            Ok(true) => gone.push(o.key),
            Ok(false) => replaced.push(o.key),
            Err(e) => report.errors.push(e.to_string()),
        }
    }
    report.replaced += replaced.len();
    report.deleted.extend(gone.iter().cloned());
    if gone.is_empty() && replaced.is_empty() {
        return Ok(());
    }
    let tenant = report.tenant_id.clone();
    with_tenant_tx(pg, &tenant, |c| {
        for (sql, keys) in [(MARK_DELETED_SQL, &gone), (RELEASE_SQL, &replaced)] {
            if !keys.is_empty() {
                c.query(sql, &[json!(keys)])?;
            }
        }
        Ok(())
    })
}

fn gc_tenant<C: PgClient, S: ObjectStore>(
    pg: &mut C,
    s3: &S,
    now: DateTime<Utc>,
    dry_run: bool,
    report: &mut TenantReport,
) -> Result<(), String> {
    let tenant = report.tenant_id.clone();
    let prefix = format!("tenants/{tenant}/refs/");
    let cutoff = now - Duration::days(GRACE_DAYS);
    let (today, pending) = load_state(pg, &tenant, now).map_err(|e| e.to_string())?;
    let pending_keys: HashSet<String> = pending.iter().map(|o| o.key.clone()).collect();
    if dry_run {
        report.deleted.extend(pending.into_iter().map(|o| o.key));
    } else {
        delete_claimed(pg, s3, pending, report).map_err(|e| e.to_string())?;
    }
    let mut left = MAX_DELETES_PER_TENANT_PER_DAY.saturating_sub(today);
    let mut token = None;
    loop {
        let page = s3
            .list(&prefix, None, token.as_deref())
            .map_err(|e| e.to_string())?;
        report.scanned += page.objects.len();
        let expired: Vec<Object> = page
            .objects
            .into_iter()
            .filter(|o| o.last_modified < cutoff && o.key.starts_with(&prefix))
            .filter(|o| !pending_keys.contains(&o.key))
            .collect();
        if !expired.is_empty() {
            let keys: Vec<String> = expired.iter().map(|o| o.key.clone()).collect();
            let live = with_tenant_tx(pg, &tenant, |c| live_refs(c, &tenant, &keys))
                .map_err(|e| e.to_string())?;
            report.live += live.len();
            // The cap counts deletions, not candidates: old live objects must not starve the rest.
            let mut orphans: Vec<Object> =
                expired.into_iter().filter(|o| !live.contains(&o.key)).collect();
            if orphans.len() > left {
                report.capped = true;
                orphans.truncate(left);
            }
            left -= orphans.len();
            if dry_run {
                report.deleted.extend(orphans.into_iter().map(|o| o.key));
            } else if !orphans.is_empty() {
                let claimed = claim(pg, &tenant, orphans, now).map_err(|e| e.to_string())?;
                delete_claimed(pg, s3, claimed, report).map_err(|e| e.to_string())?;
            }
            if report.capped {
                return Ok(());
            }
        }
        token = page.next;
        if token.is_none() {
            return Ok(());
        }
    }
}

/// One pass over every tenant. A tenant's failure is recorded and does not stop the others.
pub fn run_object_gc<C: PgClient, S: ObjectStore>(
    pg: &mut C,
    s3: &S,
    now: DateTime<Utc>,
    dry_run: bool,
) -> Result<Report, S3Error> {
    let mut report = Report {
        dry_run,
        ..Report::default()
    };
    for tenant_id in list_tenants(s3)? {
        let mut t = TenantReport {
            tenant_id,
            ..TenantReport::default()
        };
        if let Err(e) = gc_tenant(pg, s3, now, dry_run, &mut t) {
            t.errors.push(e);
        }
        report.tenants.push(t);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeMap;
    use std::rc::Rc;

    const T1: &str = "11111111-1111-4111-8111-111111111111";
    const T2: &str = "22222222-2222-4222-8222-222222222222";

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }
    const NOW: &str = "2027-04-01T00:00:00Z"; // cutoff = 2027-01-01
    const OLD: &str = "2026-12-31T23:59:59Z";
    const EDGE: &str = "2027-01-01T00:00:00Z";

    /// key → (last_modified, etag)
    type Bucket = Rc<RefCell<BTreeMap<String, (&'static str, &'static str)>>>;

    #[derive(Default)]
    struct FakeS3 {
        objects: Bucket,
        page: usize,
        fail_delete: RefCell<bool>,
        /// Replace the object between HEAD and DELETE.
        swap_before_delete: bool,
    }
    impl FakeS3 {
        fn of(objects: Vec<(String, &'static str)>) -> Self {
            Self {
                objects: Rc::new(RefCell::new(
                    objects.into_iter().map(|(k, t)| (k, (t, "e1"))).collect(),
                )),
                ..Self::default()
            }
        }
        fn keys(&self) -> Vec<String> {
            self.objects.borrow().keys().cloned().collect()
        }
    }
    impl ObjectStore for FakeS3 {
        fn list(&self, prefix: &str, delim: Option<&str>, token: Option<&str>) -> Result<Page, S3Error> {
            if delim.is_some() {
                return Ok(Page {
                    prefixes: vec![
                        format!("tenants/{T1}/"),
                        format!("tenants/{T2}/"),
                        "tenants/not-a-uuid/".into(),
                    ],
                    ..Page::default()
                });
            }
            let size = if self.page == 0 { 1000 } else { self.page };
            // Continuation is by key, as in S3: deleting listed objects must not skip others.
            let mut objects: Vec<Object> = self.objects.borrow().iter()
                .filter(|(k, _)| k.starts_with(prefix) && token.is_none_or(|t| k.as_str() > t))
                .map(|(k, (t, e))| Object { key: k.clone(), last_modified: at(t), etag: e.to_string() })
                .collect();
            let more = objects.len() > size;
            objects.truncate(size);
            let next = more.then(|| objects.last().unwrap().key.clone());
            Ok(Page { objects, next, ..Page::default() })
        }
        fn head(&self, key: &str) -> Result<Option<Object>, S3Error> {
            Ok(self.objects.borrow().get(key).map(|(t, e)| Object {
                key: key.into(), last_modified: at(t), etag: e.to_string(),
            }))
        }
        fn delete_if_match(&self, key: &str, etag: &str) -> Result<(), S3Error> {
            if *self.fail_delete.borrow() {
                return Err(S3Error::Status(503));
            }
            if self.swap_before_delete {
                self.objects.borrow_mut().insert(key.into(), (NOW, "e2"));
            }
            if self.objects.borrow().get(key).is_some_and(|o| o.1 != etag) {
                return Err(S3Error::Status(412));
            }
            self.objects.borrow_mut().remove(key);
            Ok(())
        }
    }

    /// Answers with the refs it is given, honouring the GUC like RLS does.
    #[derive(Default)]
    struct FakePg {
        live: Vec<String>,
        /// Reference committed after the first look, before the locks are granted.
        late_ref: Option<String>,
        hidden_by_policy: bool,
        guc: Option<String>,
        drop_guc: bool,
        fail_tenant: Option<&'static str>,
        fail_mark: bool,
        /// key → (state, object, claimed_at)
        rows: BTreeMap<String, (&'static str, Value, String)>,
        calls: Vec<&'static str>,
    }
    impl PgClient for FakePg {
        fn query(&mut self, sql: &str, p: &[Value]) -> Result<Vec<Value>, StoreError> {
            if sql.contains("set_config") {
                self.guc = p[0].as_str().filter(|_| !self.drop_guc).map(str::to_string);
                return Ok(vec![]);
            }
            if sql == "BEGIN" {
                self.guc = None; // transaction-local
            }
            if self.fail_tenant.is_some() && self.guc.as_deref() == self.fail_tenant {
                return Err(bad("down"));
            }
            let keys = |v: &Value| -> Vec<String> {
                v.as_array().unwrap().iter().map(|k| k.as_str().unwrap().to_string()).collect()
            };
            let mine = |k: &str| self.guc.as_deref().is_some_and(|g| k.contains(g));
            match sql {
                LIVE_REFS_SQL => {
                    self.calls.push("live");
                    let live: Vec<_> = keys(&p[0]).into_iter()
                        .filter(|k| self.guc.is_some() && self.live.contains(k)).collect();
                    Ok(vec![json!({"tenant": self.guc, "visible": !self.hidden_by_policy, "live": live})])
                }
                STATE_SQL => {
                    let mine: Vec<_> = self.rows.iter().filter(|(k, _)| mine(k)).collect();
                    let pending: Vec<_> = mine.iter().filter(|r| r.1.0 == "pending").map(|r| &r.1.1).collect();
                    let today = mine.iter().filter(|r| r.1.2.as_str() >= p[0].as_str().unwrap()).count();
                    Ok(vec![json!({"today": today, "pending": pending})])
                }
                LOCK_KEYS_SQL => {
                    self.calls.push("lock");
                    self.live.extend(self.late_ref.take());
                    Ok(vec![])
                }
                CLAIM_SQL => {
                    self.calls.push("claim");
                    for o in p[1].as_array().unwrap() {
                        self.rows.insert(o["key"].as_str().unwrap().into(),
                            ("pending", o.clone(), p[2].as_str().unwrap().into()));
                    }
                    Ok(vec![])
                }
                MARK_DELETED_SQL | RELEASE_SQL if self.fail_mark => Err(bad("down")),
                MARK_DELETED_SQL => {
                    for k in keys(&p[0]) { self.rows.get_mut(&k).unwrap().0 = "deleted"; }
                    Ok(vec![])
                }
                RELEASE_SQL => {
                    for k in keys(&p[0]) { self.rows.remove(&k); }
                    Ok(vec![])
                }
                _ => Ok(vec![]),
            }
        }
    }

    fn key(t: &str, n: usize) -> String {
        format!("tenants/{t}/refs/2026/12/{n:04}")
    }
    fn run(pg: &mut FakePg, s3: &FakeS3, now: &str) -> Report {
        run_object_gc(pg, s3, at(now), false).unwrap()
    }

    #[test]
    fn deletes_only_expired_unreferenced() {
        let bundle = format!("tenants/{T1}/bundles/agent/x");
        let s3 = FakeS3::of(vec![(key(T1, 1), OLD), (key(T1, 2), OLD), (key(T1, 3), EDGE),
            (bundle.clone(), OLD), (key(T2, 1), OLD)]);
        let mut pg = FakePg { live: vec![key(T1, 2)], ..FakePg::default() };
        let r = run(&mut pg, &s3, NOW);
        assert_eq!(s3.keys(), vec![bundle, key(T1, 2), key(T1, 3)]);
        assert!(!r.failed());
        let j = r.to_json();
        assert_eq!((j["scanned"].as_u64(), j["skipped"].as_u64(), j["deleted"].as_u64()), (Some(4), Some(1), Some(2)));
        assert_eq!(pg.rows[&key(T1, 1)].0, "deleted");
    }

    #[test]
    fn reference_registered_after_the_first_look_wins() {
        let s3 = FakeS3::of(vec![(key(T1, 1), OLD), (key(T1, 2), OLD)]);
        let mut pg = FakePg { late_ref: Some(key(T1, 1)), ..FakePg::default() };
        let r = run(&mut pg, &s3, NOW);
        assert_eq!(s3.keys(), vec![key(T1, 1)]);
        assert!(!pg.rows.contains_key(&key(T1, 1)) && !r.failed());
        // Judge, lock, judge again, and only then record the claim.
        assert_eq!(pg.calls[..4], ["live", "lock", "live", "claim"]);
    }

    #[test]
    fn replaced_object_is_kept_and_released() {
        let mut s3 = FakeS3::of(vec![(key(T1, 1), OLD)]);
        s3.swap_before_delete = true;
        let mut pg = FakePg::default();
        let r = run(&mut pg, &s3, NOW);
        assert_eq!(s3.keys(), vec![key(T1, 1)]);
        assert_eq!((r.tenants[0].replaced, r.failed()), (1, false));
        assert!(pg.rows.is_empty(), "a kept object must accept references again");
    }

    #[test]
    fn failed_delete_stays_pending_and_the_next_run_finishes_it() {
        let s3 = FakeS3::of(vec![(key(T1, 1), OLD)]);
        *s3.fail_delete.borrow_mut() = true;
        let mut pg = FakePg::default();
        let r = run(&mut pg, &s3, NOW);
        assert!(r.failed() && r.tenants[0].deleted.is_empty());
        assert_eq!(pg.rows[&key(T1, 1)].0, "pending");
        *s3.fail_delete.borrow_mut() = false;
        let r = run(&mut pg, &s3, "2027-04-02T00:00:00Z");
        assert!(!r.failed() && s3.keys().is_empty());
        assert_eq!(pg.rows[&key(T1, 1)].0, "deleted");
    }

    #[test]
    fn crash_after_s3_delete_is_completed_later() {
        // T1 still has a young object, so the tenant prefix is still listed.
        let s3 = FakeS3::of(vec![(key(T1, 1), OLD), (key(T1, 9), NOW)]);
        let mut pg = FakePg { fail_mark: true, ..FakePg::default() };
        assert!(run(&mut pg, &s3, NOW).failed());
        assert_eq!((s3.keys().len(), pg.rows[&key(T1, 1)].0), (1, "pending"));
        pg.fail_mark = false;
        assert!(!run(&mut pg, &s3, NOW).failed());
        assert_eq!(pg.rows[&key(T1, 1)].0, "deleted");
    }

    #[test]
    fn untrustworthy_reference_answer_deletes_nothing() {
        for (pg, why) in [
            (FakePg { drop_guc: true, ..FakePg::default() }, "guc_mismatch"),
            (FakePg { hidden_by_policy: true, ..FakePg::default() }, "rls_policy_unexpected"),
        ] {
            let s3 = FakeS3::of(vec![(key(T1, 1), OLD)]);
            let mut pg = FakePg { live: vec![key(T1, 1)], ..pg };
            let r = run(&mut pg, &s3, NOW);
            assert_eq!(s3.keys().len(), 1);
            assert!(r.tenants[0].errors[0].contains(why));
        }
    }

    #[test]
    fn db_failure_keeps_that_tenant_and_continues() {
        let s3 = FakeS3::of(vec![(key(T1, 1), OLD), (key(T2, 1), OLD)]);
        let mut pg = FakePg { fail_tenant: Some(T1), ..FakePg::default() };
        let r = run(&mut pg, &s3, NOW);
        assert_eq!(s3.keys(), vec![key(T1, 1)]);
        assert_eq!(r.to_json()["failed"][0]["tenant_id"], T1);
    }

    #[test]
    fn cap_is_per_day_across_runs_and_ignores_live_objects() {
        let mut s3 = FakeS3::of((0..260).map(|n| (key(T1, n), OLD)).collect());
        s3.page = 50;
        let mut pg = FakePg { live: (0..120).map(|n| key(T1, n)).collect(), ..FakePg::default() };
        let r = run(&mut pg, &s3, NOW);
        assert_eq!(r.tenants[0].deleted.len(), MAX_DELETES_PER_TENANT_PER_DAY);
        assert_eq!(r.tenants[0].deleted[0], key(T1, 120));
        assert!(r.tenants[0].capped);
        // Same UTC day again (manual run, Job retry): nothing more.
        let r = run(&mut pg, &s3, "2027-04-01T23:59:59Z");
        assert!(r.tenants[0].deleted.is_empty() && r.tenants[0].capped);
        let r = run(&mut pg, &s3, "2027-04-02T00:00:00Z");
        assert_eq!((r.tenants[0].deleted.len(), r.tenants[0].capped), (40, false));
        assert_eq!(s3.keys().len(), 120);
    }

    #[test]
    fn dry_run_changes_nothing() {
        let s3 = FakeS3::of(vec![(key(T1, 1), OLD)]);
        let mut pg = FakePg::default();
        let r = run_object_gc(&mut pg, &s3, at(NOW), true).unwrap();
        assert_eq!((s3.keys().len(), pg.rows.len()), (1, 0));
        assert_eq!((r.to_json()["would_delete"].as_u64(), r.to_json()["deleted"].as_u64()), (Some(1), Some(0)));
    }
}
