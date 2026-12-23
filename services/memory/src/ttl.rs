//! Monthly partition TTL (ARCHITECTURE §6.2.2 · deploy/docs/memory-ttl-policy.md · memory-ttl-drop.md).
//!
//! Candidates come from the live catalog, never from a guessed name list. A partition is dropped
//! only when its name is on the allowlist AND its catalog bounds are exactly that UTC month.
//! Cold `episodic` months are reported as `needs_archive`; only the archive job may drop them.

use crate::job_runs;
use crate::store::{PgClient, StoreError};
use chrono::{DateTime, Duration, Months, TimeZone, Utc};
use serde_json::{json, Value};

pub const SHORT_TERM_HOT_DAYS: i64 = 14;
pub const AUDIT_HOT_MONTHS: u32 = 12;
pub const EPISODIC_HOT_MONTHS: u32 = 24;

pub const SCHEMA: &str = "public";

/// Partitions of the three monthly parents, with the parent and OID the catalog actually records.
/// The schema is pinned: `search_path` must not decide what gets dropped.
/// `$1` = one OID, or 0 for all (always a number: sqlx reuses the statement by its text).
pub const LIST_PARTITIONS_SQL: &str = "\
SELECT c.oid::bigint AS oid, n.nspname::text AS schema, c.relname::text AS name, \
p.relname::text AS parent, pg_get_expr(c.relpartbound, c.oid) AS bound, \
row_security_active(c.oid) AS rls \
FROM pg_inherits i \
JOIN pg_class c ON c.oid = i.inhrelid \
JOIN pg_namespace n ON n.oid = c.relnamespace \
JOIN pg_class p ON p.oid = i.inhparent \
JOIN pg_namespace pn ON pn.oid = p.relnamespace \
WHERE pn.nspname = 'public' \
AND p.relname IN ('memory_items_short_term', 'memory_items_episodic', 'memory_audit') \
AND ($1::bigint = 0 OR c.oid::bigint = $1::bigint) \
ORDER BY c.relname";

/// DROP needs ACCESS EXCLUSIVE on the parent: give up quickly instead of queueing live traffic
/// behind it. The next daily run retries.
pub const LOCK_TIMEOUT_SQL: &str = "SET LOCAL lock_timeout = '5s'";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    ShortTerm,
    Episodic,
    Audit,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Self::ShortTerm => "short_term",
            Self::Episodic => "episodic",
            Self::Audit => "audit",
        }
    }

    fn parent(self) -> &'static str {
        match self {
            Self::ShortTerm => "memory_items_short_term",
            Self::Episodic => "memory_items_episodic",
            Self::Audit => "memory_audit",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Drop,
    NeedsArchive,
    Keep,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition {
    pub oid: i64,
    pub name: String,
    pub kind: Kind,
    pub upper: DateTime<Utc>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub dry_run: bool,
    pub dropped: Vec<Value>,
    /// Dry run only: what a real run would drop.
    pub would_drop: Vec<Value>,
    pub needs_archive: Vec<String>,
    pub kept: Vec<String>,
    /// Unexpected name or bounds: never touched, always reported.
    pub skipped: Vec<Value>,
    pub failed: Vec<Value>,
}

impl Report {
    pub fn to_json(&self) -> Value {
        json!({
            "dry_run": self.dry_run,
            "dropped": self.dropped,
            "would_drop": self.would_drop,
            "needs_archive": self.needs_archive,
            "kept": self.kept,
            "skipped": self.skipped,
            "failed": self.failed,
        })
    }
}

/// Allowlist: `<known prefix>YYYY_MM`, nothing else. Returns the UTC month `[lower, upper)`.
fn month_from_name(name: &str) -> Option<(Kind, DateTime<Utc>, DateTime<Utc>)> {
    let (kind, tag) = [
        ("memory_items_short_term_", Kind::ShortTerm),
        ("memory_items_episodic_", Kind::Episodic),
        ("memory_audit_", Kind::Audit),
    ]
    .into_iter()
    .find_map(|(prefix, kind)| name.strip_prefix(prefix).map(|tag| (kind, tag)))?;
    let (y, m) = tag.split_once('_')?;
    let digits = |s: &str, n: usize| s.len() == n && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(y, 4) || !digits(m, 2) {
        return None;
    }
    let lower = Utc
        .with_ymd_and_hms(y.parse().ok()?, m.parse().ok()?, 1, 0, 0, 0)
        .single()?;
    Some((kind, lower, lower.checked_add_months(Months::new(1))?))
}

/// `FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00')`.
/// The offset follows the session time zone, so compare instants, not text.
fn parse_bound(bound: &str) -> Option<(DateTime<Utc>, DateTime<Utc>)> {
    let rest = bound.strip_prefix("FOR VALUES FROM ('")?;
    let (lower, rest) = rest.split_once("') TO ('")?;
    let upper = rest.strip_suffix("')")?;
    let ts = |s: &str| {
        DateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%#z")
            .ok()
            .map(|t| t.with_timezone(&Utc))
    };
    Some((ts(lower)?, ts(upper)?))
}

/// Name, schema, actual parent and actual bounds must all tell the same story.
pub fn parse_partition(row: &Value) -> Result<Partition, &'static str> {
    let text = |k: &str| row.get(k).and_then(Value::as_str).unwrap_or("");
    let (kind, lower, upper) = month_from_name(text("name")).ok_or("unexpected_name")?;
    if text("schema") != SCHEMA {
        return Err("unexpected_schema");
    }
    if text("parent") != kind.parent() {
        return Err("parent_mismatch");
    }
    match parse_bound(text("bound")) {
        Some(b) if b == (lower, upper) => Ok(Partition {
            oid: row.get("oid").and_then(Value::as_i64).ok_or("oid_missing")?,
            name: text("name").to_string(),
            kind,
            upper,
        }),
        Some(_) => Err("bounds_mismatch"),
        None => Err("unexpected_bounds"),
    }
}

/// Policy: expired iff `upper <= now - hot window` (month boundaries get no extra grace).
pub fn decide(kind: Kind, upper: DateTime<Utc>, now: DateTime<Utc>) -> Action {
    let cutoff = match kind {
        Kind::ShortTerm => now.checked_sub_signed(Duration::days(SHORT_TERM_HOT_DAYS)),
        Kind::Audit => now.checked_sub_months(Months::new(AUDIT_HOT_MONTHS)),
        Kind::Episodic => now.checked_sub_months(Months::new(EPISODIC_HOT_MONTHS)),
    };
    match (cutoff, kind) {
        (Some(c), Kind::Episodic) if upper <= c => Action::NeedsArchive,
        (Some(c), _) if upper <= c => Action::Drop,
        _ => Action::Keep,
    }
}

/// Rows of every tenant, for the report only. `None` = RLS would hide rows from this role, so the
/// number would be wrong.
fn row_count<C: PgClient>(client: &mut C, row: &Value) -> Result<Option<i64>, StoreError> {
    if row.get("rls").and_then(Value::as_bool) != Some(false) {
        return Ok(None);
    }
    let name = row.get("name").and_then(Value::as_str).unwrap_or("");
    let rows = client.query(&format!("SELECT count(*) AS n FROM \"{SCHEMA}\".\"{name}\""), &[])?;
    rows.first()
        .and_then(|r| r.get("n"))
        .and_then(Value::as_i64)
        .map(Some)
        .ok_or_else(|| StoreError::QueryFailed("row_count_missing".into()))
}

/// Lock, then check again: between listing and locking the name could have been re-used for another
/// table, or the partition re-attached elsewhere. Parent first — the order DROP itself uses.
fn drop_partition<C: PgClient>(
    client: &mut C,
    part: &Partition,
    run_id: Option<&str>,
) -> Result<Option<i64>, StoreError> {
    let (name, parent) = (&part.name, part.kind.parent());
    client.query("BEGIN", &[])?;
    let out = (|| {
        client.query(LOCK_TIMEOUT_SQL, &[])?;
        for table in [parent, name.as_str()] {
            client.query(
                &format!("LOCK TABLE ONLY \"{SCHEMA}\".\"{table}\" IN ACCESS EXCLUSIVE MODE"),
                &[],
            )?;
        }
        let now = client.query(LIST_PARTITIONS_SQL, &[json!(part.oid)])?;
        let row = match now.as_slice() {
            [row] if parse_partition(row).as_ref() == Ok(part) => row,
            _ => return Err(StoreError::QueryFailed("partition_changed_since_listing".into())),
        };
        let rows = row_count(client, row)?;
        // No CASCADE: an unexpected dependent object must fail loudly.
        client.query(&format!("DROP TABLE \"{SCHEMA}\".\"{name}\" RESTRICT"), &[])?;
        if let Some(id) = run_id {
            job_runs::log_drop(client, id, json!({"name": name, "rows": rows}))?;
        }
        client.query("COMMIT", &[])?;
        Ok(rows)
    })();
    if out.is_err() {
        let _ = client.query("ROLLBACK", &[]);
    }
    out
}

/// One pass. A failed partition is recorded and does not stop the others.
pub fn run_ttl<C: PgClient>(
    client: &mut C,
    now: DateTime<Utc>,
    dry_run: bool,
    run_id: Option<&str>,
) -> Result<Report, StoreError> {
    let mut report = Report {
        dry_run,
        ..Report::default()
    };
    let rows = client.query(LIST_PARTITIONS_SQL, &[json!(0)])?;
    // The ensure job always keeps future months, so a parent without partitions means we are looking
    // at the wrong database or cannot see the tables. That must not pass as "nothing to do".
    for kind in [Kind::ShortTerm, Kind::Episodic, Kind::Audit] {
        if !rows.iter().any(|r| r["parent"] == kind.parent()) {
            report
                .failed
                .push(json!({"name": kind.parent(), "error": "no_partitions_visible"}));
        }
    }
    for row in rows {
        let part = match parse_partition(&row) {
            Ok(p) => p,
            Err(reason) => {
                report
                    .skipped
                    .push(json!({"name": row["name"], "parent": row["parent"], "reason": reason}));
                continue;
            }
        };
        let name = part.name.clone();
        match decide(part.kind, part.upper, now) {
            Action::Keep => report.kept.push(name),
            Action::NeedsArchive => report.needs_archive.push(name),
            Action::Drop => {
                let result = if dry_run {
                    row_count(client, &row)
                } else {
                    drop_partition(client, &part, run_id)
                };
                match result {
                    Ok(rows) => {
                        let entry = json!({"name": name, "kind": part.kind.as_str(), "rows": rows});
                        if dry_run {
                            report.would_drop.push(entry);
                        } else {
                            report.dropped.push(entry);
                        }
                    }
                    Err(e) => report
                        .failed
                        .push(json!({"name": name, "error": e.to_string()})),
                }
            }
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    /// Catalog rows in, executed SQL out. `relisted` replaces the catalog once locks are taken.
    #[derive(Default)]
    struct Fake {
        parts: Vec<Value>,
        relisted: Option<Vec<Value>>,
        fail_on: Option<&'static str>,
        calls: Vec<String>,
    }

    impl PgClient for Fake {
        fn query(&mut self, sql: &str, p: &[Value]) -> Result<Vec<Value>, StoreError> {
            self.calls.push(sql.to_string());
            if sql == LIST_PARTITIONS_SQL {
                return Ok(match p[0].as_i64() {
                    Some(0) => self.parts.clone(),
                    oid => {
                        let oid = oid.unwrap();
                        let now = self.relisted.as_ref().unwrap_or(&self.parts);
                        now.iter().filter(|r| r["oid"] == oid).cloned().collect()
                    }
                });
            }
            if sql.starts_with("SELECT count(*)") {
                return Ok(vec![json!({"n": 3})]);
            }
            if sql.starts_with("DROP") && self.fail_on.is_some_and(|n| sql.contains(n)) {
                return Err(StoreError::QueryFailed("lock timeout".into()));
            }
            Ok(vec![])
        }
    }

    impl Fake {
        /// The given partitions plus one far-future month per parent, as the ensure job leaves them.
        fn with(parts: Vec<Value>) -> Self {
            let far = "FOR VALUES FROM ('2099-01-01 00:00:00+00') TO ('2099-02-01 00:00:00+00')";
            let mut all = parts;
            for p in ["memory_audit", "memory_items_episodic", "memory_items_short_term"] {
                all.push(row(900 + all.len() as i64, &format!("{p}_2099_01"), p, far));
            }
            Self { parts: all, ..Self::default() }
        }
        fn drops(&self) -> Vec<&String> {
            self.calls.iter().filter(|c| c.starts_with("DROP")).collect()
        }
    }

    fn row(oid: i64, name: &str, parent: &str, bound: &str) -> Value {
        json!({"oid": oid, "schema": "public", "name": name, "parent": parent, "bound": bound, "rls": false})
    }
    fn part(name: &str, bound: &str) -> Value {
        row(1, name, &name[..name.len() - 8], bound)
    }

    const NOV: &str = "FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00')";
    const DEC: &str = "FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')";
    const SHORT_NOV: &str = "memory_items_short_term_2026_11";

    #[test]
    fn short_term_expires_exactly_14_days_after_month_end() {
        let upper = at("2026-12-01T00:00:00Z");
        let d = |now| decide(Kind::ShortTerm, upper, at(now));
        assert_eq!(d("2026-12-14T23:59:59Z"), Action::Keep);
        assert_eq!(d("2026-12-15T00:00:00Z"), Action::Drop);
    }

    #[test]
    fn audit_and_episodic_windows() {
        let upper = at("2026-12-01T00:00:00Z");
        assert_eq!(decide(Kind::Audit, upper, at("2027-11-30T23:59:59Z")), Action::Keep);
        assert_eq!(decide(Kind::Audit, upper, at("2027-12-01T00:00:00Z")), Action::Drop);
        assert_eq!(decide(Kind::Episodic, upper, at("2028-11-30T23:59:59Z")), Action::Keep);
        assert_eq!(
            decide(Kind::Episodic, upper, at("2028-12-01T00:00:00Z")),
            Action::NeedsArchive
        );
    }

    #[test]
    fn name_schema_parent_and_bounds_must_agree() {
        assert_eq!(
            parse_partition(&part(SHORT_NOV, NOV)).unwrap().upper,
            at("2026-12-01T00:00:00Z")
        );
        // December wraps the year; a non-UTC session prints the same instants differently.
        assert!(parse_partition(&part("memory_audit_2026_12", DEC)).is_ok());
        assert!(parse_partition(&part(
            "memory_items_episodic_2026_11",
            "FOR VALUES FROM ('2026-11-01 09:00:00+09') TO ('2026-12-01 09:00:00+09')"
        ))
        .is_ok());
        for bad in [
            "memory_items_long_term",
            "memory_items_short_term_2026_13",
            "memory_items_short_term_2026_1",
            "memory_items_short_term_2026_11_old",
            "memory_items_short_term_2026_11\"; DROP TABLE x; --",
            "memory_audit_+026_11",
        ] {
            let r = parse_partition(&row(1, bad, "memory_items_short_term", NOV));
            assert_eq!(r, Err("unexpected_name"), "{bad}");
        }
        assert_eq!(
            parse_partition(&part("memory_items_short_term_2026_10", NOV)),
            Err("bounds_mismatch")
        );
        assert_eq!(parse_partition(&part(SHORT_NOV, "DEFAULT")), Err("unexpected_bounds"));
        // An episodic partition named like a short_term one would lose 24 months of retention.
        assert_eq!(
            parse_partition(&row(1, SHORT_NOV, "memory_items_episodic", NOV)),
            Err("parent_mismatch")
        );
        let mut other = part(SHORT_NOV, NOV);
        other["schema"] = json!("scratch");
        assert_eq!(parse_partition(&other), Err("unexpected_schema"));
    }

    #[test]
    fn drops_only_expired_and_reports_the_rest() {
        let mut c = Fake::with(vec![
            row(1, "memory_audit_2026_11", "memory_audit", NOV),
            row(2, "memory_items_episodic_2026_11", "memory_items_episodic", NOV),
            row(3, SHORT_NOV, "memory_items_short_term", NOV),
            row(4, "memory_items_short_term_2026_12", "memory_items_short_term", DEC),
            row(5, "memory_items_short_term_scratch", "memory_items_short_term", NOV),
        ]);
        let r = run_ttl(&mut c, at("2026-12-22T00:00:00Z"), false, None).unwrap();
        assert_eq!(r.dropped, vec![json!({"name": SHORT_NOV, "kind": "short_term", "rows": 3})]);
        assert_eq!(
            c.drops(),
            vec!["DROP TABLE \"public\".\"memory_items_short_term_2026_11\" RESTRICT"]
        );
        assert_eq!(r.kept.len(), 6);
        assert_eq!(r.skipped[0]["reason"], "unexpected_name");
        assert!(r.failed.is_empty());
        let begin = c.calls.iter().position(|s| s == "BEGIN").unwrap();
        let tx = &c.calls[begin + 1..];
        assert_eq!(tx[0], LOCK_TIMEOUT_SQL);
        assert!(tx[1].contains("ONLY \"public\".\"memory_items_short_term\" IN ACCESS EXCLUSIVE"));
        assert!(tx[2].contains(SHORT_NOV) && tx[2].starts_with("LOCK TABLE"));
        assert_eq!(tx[3], LIST_PARTITIONS_SQL);
        assert_eq!(tx.last().unwrap(), "COMMIT");
    }

    #[test]
    fn change_between_listing_and_lock_aborts_the_drop() {
        let listed = row(3, SHORT_NOV, "memory_items_short_term", NOV);
        for now in [
            // renamed (its old name may now belong to another table)
            row(3, "memory_items_short_term_2026_10", "memory_items_short_term", NOV),
            // re-attached elsewhere, or with other bounds
            row(3, SHORT_NOV, "memory_items_episodic", NOV),
            row(3, SHORT_NOV, "memory_items_short_term", DEC),
            // recreated: the listed OID no longer exists
            row(4, SHORT_NOV, "memory_items_short_term", NOV),
        ] {
            let mut c = Fake::with(vec![listed.clone()]);
            c.relisted = Some(vec![now.clone()]);
            let r = run_ttl(&mut c, at("2026-12-22T00:00:00Z"), false, None).unwrap();
            assert!(c.drops().is_empty() && r.dropped.is_empty(), "{now}");
            assert!(r.failed[0]["error"].as_str().unwrap().contains("changed_since_listing"));
            assert_eq!(c.calls.last().unwrap(), "ROLLBACK");
        }
    }

    #[test]
    fn cold_episodic_is_never_dropped() {
        let mut c = Fake::with(vec![part("memory_items_episodic_2026_11", NOV)]);
        let r = run_ttl(&mut c, at("2030-01-01T00:00:00Z"), false, None).unwrap();
        assert_eq!(r.needs_archive, vec!["memory_items_episodic_2026_11"]);
        assert!(c.drops().is_empty());
    }

    #[test]
    fn dry_run_reports_without_dropping_or_locking() {
        let mut c = Fake::with(vec![part(SHORT_NOV, NOV)]);
        let r = run_ttl(&mut c, at("2026-12-22T00:00:00Z"), true, None).unwrap();
        assert_eq!(r.would_drop.len(), 1);
        assert!(r.dropped.is_empty() && c.calls.iter().all(|s| s.starts_with("SELECT")));
    }

    #[test]
    fn one_failure_rolls_back_and_does_not_stop_others() {
        let mut c = Fake::with(vec![
            row(1, "memory_audit_2026_11", "memory_audit", NOV),
            row(2, SHORT_NOV, "memory_items_short_term", NOV),
        ]);
        c.fail_on = Some("memory_audit_2026_11");
        let r = run_ttl(&mut c, at("2028-01-01T00:00:00Z"), false, None).unwrap();
        assert_eq!(r.failed[0]["name"], "memory_audit_2026_11");
        assert_eq!(r.dropped[0]["name"], SHORT_NOV);
        assert!(c.calls.iter().any(|s| s == "ROLLBACK"));
    }

    #[test]
    fn invisible_parent_is_a_failure_not_an_empty_success() {
        let r = run_ttl(&mut Fake::default(), at("2026-12-22T00:00:00Z"), false, None).unwrap();
        assert_eq!(r.failed.len(), 3);
        assert_eq!(r.failed[0]["error"], "no_partitions_visible");
    }

    #[test]
    fn row_count_is_unknown_when_rls_hides_rows() {
        let mut p = part(SHORT_NOV, NOV);
        p["rls"] = json!(true);
        let r = run_ttl(&mut Fake::with(vec![p]), at("2026-12-22T00:00:00Z"), false, None).unwrap();
        assert_eq!(r.dropped[0]["rows"], Value::Null);
    }
}
