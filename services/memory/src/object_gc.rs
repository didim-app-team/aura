//! Orphan `refs/` object GC (deploy/docs/object-store-orphan-gc.md).
//!
//! Delete only when: key is under `tenants/{tenant}/refs/`, LastModified is older than the grace,
//! and PG answered — under that tenant's GUC — that nothing references it. Any doubt keeps the object.

use crate::store::{with_tenant_tx, PgClient, StoreError};
use aura_s3::{Page, S3Client, S3Error};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const BUCKET: &str = "aura-content";
pub const GRACE_DAYS: i64 = 90;
pub const MAX_DELETES_PER_TENANT: usize = 100;

/// Which of the keys (`$1` = JSON array) are still referenced. Also returns the tenant GUC: under
/// FORCE RLS a missing GUC would hide every row and make every object look orphaned.
pub const LIVE_REFS_SQL: &str = "\
WITH k AS (SELECT jsonb_array_elements_text($1::jsonb) AS key) \
SELECT current_setting('app.tenant_id', true) AS tenant, \
COALESCE((SELECT jsonb_agg(l.key) FROM (\
  SELECT k.key FROM k JOIN memory_items m ON m.metadata #>> '{content_ref,key}' = k.key \
  UNION SELECT k.key FROM k JOIN memory_audit a ON a.detail #>> '{content_ref,key}' = k.key \
  UNION SELECT k.key FROM k JOIN agent_checkpoints c \
    ON regexp_replace(c.content_ref, '^s3://[^/]+/', '') = k.key\
) l), '[]'::jsonb) AS live";

/// The S3 operations GC needs (fake in tests).
pub trait ObjectStore {
    fn list(
        &self,
        prefix: &str,
        delimiter: Option<&str>,
        token: Option<&str>,
    ) -> Result<Page, S3Error>;
    fn delete(&self, key: &str) -> Result<(), S3Error>;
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
    fn delete(&self, key: &str) -> Result<(), S3Error> {
        S3Client::delete(self, key)
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct TenantReport {
    pub tenant_id: String,
    pub scanned: usize,
    pub live: usize,
    /// Dry run: what a real run would delete.
    pub deleted: Vec<String>,
    /// Hit the per-run cap; the rest waits for the next run.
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

/// Tenants come from the bucket, so objects of tenants missing in `tenant_meta` are covered too.
fn list_tenants<S: ObjectStore>(s3: &S) -> Result<Vec<String>, S3Error> {
    let mut out = Vec::new();
    let mut token = None;
    loop {
        let page = s3.list("tenants/", Some("/"), token.as_deref())?;
        out.extend(page.prefixes.iter().filter_map(|p| {
            let id = p.strip_prefix("tenants/")?.strip_suffix('/')?;
            uuid::Uuid::parse_str(id).ok().map(|_| id.to_string())
        }));
        token = page.next;
        if token.is_none() {
            return Ok(out);
        }
    }
}

fn live_refs<C: PgClient>(
    pg: &mut C,
    tenant: &str,
    keys: &[String],
) -> Result<HashSet<String>, StoreError> {
    let bad = |m: &str| StoreError::QueryFailed(m.to_string());
    let rows = with_tenant_tx(pg, tenant, |c| c.query(LIVE_REFS_SQL, &[json!(keys)]))?;
    let row = rows.first().ok_or_else(|| bad("live_refs_no_answer"))?;
    if row.get("tenant").and_then(Value::as_str) != Some(tenant) {
        return Err(bad("live_refs_tenant_guc_mismatch"));
    }
    row.get("live")
        .and_then(Value::as_array)
        .ok_or_else(|| bad("live_refs_no_answer"))?
        .iter()
        .map(|v| v.as_str().map(str::to_string).ok_or_else(|| bad("live_refs_invalid")))
        .collect()
}

fn gc_tenant<C: PgClient, S: ObjectStore>(
    pg: &mut C,
    s3: &S,
    cutoff: DateTime<Utc>,
    dry_run: bool,
    report: &mut TenantReport,
) -> Result<(), String> {
    let prefix = format!("tenants/{}/refs/", report.tenant_id);
    let mut token = None;
    loop {
        let page = s3
            .list(&prefix, None, token.as_deref())
            .map_err(|e| e.to_string())?;
        report.scanned += page.objects.len();
        let expired: Vec<String> = page
            .objects
            .into_iter()
            .filter(|o| o.last_modified < cutoff && o.key.starts_with(&prefix))
            .map(|o| o.key)
            .collect();
        if !expired.is_empty() {
            let live = live_refs(pg, &report.tenant_id, &expired).map_err(|e| e.to_string())?;
            report.live += live.len();
            // The cap counts deletions, not candidates: old live objects must not starve the rest.
            for key in expired.into_iter().filter(|k| !live.contains(k)) {
                if report.deleted.len() + report.errors.len() >= MAX_DELETES_PER_TENANT {
                    report.capped = true;
                    return Ok(());
                }
                if !dry_run {
                    if let Err(e) = s3.delete(&key) {
                        report.errors.push(e.to_string());
                        continue;
                    }
                }
                report.deleted.push(key);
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
    let cutoff = now - Duration::days(GRACE_DAYS);
    let mut report = Report {
        dry_run,
        ..Report::default()
    };
    for tenant_id in list_tenants(s3)? {
        let mut t = TenantReport {
            tenant_id,
            ..TenantReport::default()
        };
        if let Err(e) = gc_tenant(pg, s3, cutoff, dry_run, &mut t) {
            t.errors.push(e);
        }
        report.tenants.push(t);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aura_s3::Object;
    use std::cell::RefCell;

    const T1: &str = "11111111-1111-4111-8111-111111111111";
    const T2: &str = "22222222-2222-4222-8222-222222222222";

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }
    const NOW: &str = "2027-04-01T00:00:00Z"; // cutoff = 2027-01-01
    const OLD: &str = "2026-12-31T23:59:59Z";
    const EDGE: &str = "2027-01-01T00:00:00Z";

    #[derive(Default)]
    struct FakeS3 {
        objects: Vec<(String, &'static str)>,
        page: usize,
        fail_delete: bool,
        deleted: RefCell<Vec<String>>,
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
            let all: Vec<_> = self.objects.iter().filter(|o| o.0.starts_with(prefix)).collect();
            let from: usize = token.map_or(0, |t| t.parse().unwrap());
            let size = if self.page == 0 { 1000 } else { self.page };
            Ok(Page {
                objects: all.iter().skip(from).take(size)
                    .map(|(k, t)| Object { key: k.clone(), last_modified: at(t) }).collect(),
                next: (from + size < all.len()).then(|| (from + size).to_string()),
                ..Page::default()
            })
        }
        fn delete(&self, key: &str) -> Result<(), S3Error> {
            if self.fail_delete {
                return Err(S3Error::Status(503));
            }
            self.deleted.borrow_mut().push(key.to_string());
            Ok(())
        }
    }

    /// Answers with the refs it is given, honouring the GUC like RLS does.
    #[derive(Default)]
    struct FakePg {
        live: Vec<String>,
        guc: Option<String>,
        drop_guc: bool,
        fail_tenant: Option<&'static str>,
    }
    impl PgClient for FakePg {
        fn query(&mut self, sql: &str, p: &[Value]) -> Result<Vec<Value>, StoreError> {
            if sql.contains("set_config") {
                self.guc = p[0].as_str().filter(|_| !self.drop_guc).map(str::to_string);
            }
            if sql != LIVE_REFS_SQL {
                return Ok(vec![]);
            }
            if self.fail_tenant.is_some() && self.guc.as_deref() == self.fail_tenant {
                return Err(StoreError::QueryFailed("down".into()));
            }
            let asked = p[0].as_array().unwrap();
            let live: Vec<_> = asked.iter()
                .filter(|k| self.guc.is_some() && self.live.iter().any(|l| Some(l.as_str()) == k.as_str()))
                .collect();
            Ok(vec![json!({"tenant": self.guc, "live": live})])
        }
    }

    fn key(t: &str, n: usize) -> String {
        format!("tenants/{t}/refs/2026/12/{n:04}")
    }

    #[test]
    fn deletes_only_expired_unreferenced() {
        let s3 = FakeS3 {
            objects: vec![(key(T1, 1), OLD), (key(T1, 2), OLD), (key(T1, 3), EDGE),
                (format!("tenants/{T1}/bundles/agent/x"), OLD), (key(T2, 1), OLD)],
            ..FakeS3::default()
        };
        let mut pg = FakePg { live: vec![key(T1, 2)], ..FakePg::default() };
        let r = run_object_gc(&mut pg, &s3, at(NOW), false).unwrap();
        assert_eq!(*s3.deleted.borrow(), vec![key(T1, 1), key(T2, 1)]);
        assert!(!r.failed());
        let j = r.to_json();
        assert_eq!((j["scanned"].as_u64(), j["skipped"].as_u64(), j["deleted"].as_u64()), (Some(4), Some(1), Some(2)));
    }

    #[test]
    fn missing_tenant_guc_deletes_nothing() {
        let s3 = FakeS3 { objects: vec![(key(T1, 1), OLD)], ..FakeS3::default() };
        let mut pg = FakePg { live: vec![key(T1, 1)], drop_guc: true, ..FakePg::default() };
        let r = run_object_gc(&mut pg, &s3, at(NOW), false).unwrap();
        assert!(s3.deleted.borrow().is_empty() && r.failed());
        assert!(r.tenants[0].errors[0].contains("guc_mismatch"));
    }

    #[test]
    fn db_failure_keeps_that_tenant_and_continues() {
        let s3 = FakeS3 { objects: vec![(key(T1, 1), OLD), (key(T2, 1), OLD)], ..FakeS3::default() };
        let mut pg = FakePg { fail_tenant: Some(T1), ..FakePg::default() };
        let r = run_object_gc(&mut pg, &s3, at(NOW), false).unwrap();
        assert_eq!(*s3.deleted.borrow(), vec![key(T2, 1)]);
        assert_eq!(r.to_json()["failed"][0]["tenant_id"], T1);
    }

    #[test]
    fn cap_counts_deletions_across_pages_not_live_objects() {
        let s3 = FakeS3 {
            objects: (0..260).map(|n| (key(T1, n), OLD)).collect(),
            page: 50,
            ..FakeS3::default()
        };
        let mut pg = FakePg { live: (0..120).map(|n| key(T1, n)).collect(), ..FakePg::default() };
        let r = run_object_gc(&mut pg, &s3, at(NOW), false).unwrap();
        assert_eq!(s3.deleted.borrow().len(), MAX_DELETES_PER_TENANT);
        assert_eq!(s3.deleted.borrow()[0], key(T1, 120));
        assert!(r.tenants[0].capped);
    }

    #[test]
    fn dry_run_deletes_nothing() {
        let s3 = FakeS3 { objects: vec![(key(T1, 1), OLD)], ..FakeS3::default() };
        let r = run_object_gc(&mut FakePg::default(), &s3, at(NOW), true).unwrap();
        assert!(s3.deleted.borrow().is_empty());
        assert_eq!(r.to_json()["would_delete"], 1);
        assert_eq!(r.to_json()["deleted"], 0);
    }

    #[test]
    fn delete_failure_is_reported() {
        let s3 = FakeS3 { objects: vec![(key(T1, 1), OLD)], fail_delete: true, ..FakeS3::default() };
        let r = run_object_gc(&mut FakePg::default(), &s3, at(NOW), false).unwrap();
        assert!(r.failed() && r.tenants[0].deleted.is_empty());
    }
}
