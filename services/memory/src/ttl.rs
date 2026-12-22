//! Monthly partition TTL (ARCHITECTURE §6.2.2 · deploy/docs/memory-ttl-policy.md · memory-ttl-drop.md).
//!
//! Candidates come from the live catalog, never from a guessed name list. A partition is dropped
//! only when its name is on the allowlist AND its catalog bounds are exactly that UTC month.
//! Cold `episodic` months are reported as `needs_archive`; only the archive job may drop them.

use crate::store::{PgClient, StoreError};
use chrono::{DateTime, Duration, Months, TimeZone, Utc};
use serde_json::{json, Value};

pub const SHORT_TERM_HOT_DAYS: i64 = 14;
pub const AUDIT_HOT_MONTHS: u32 = 12;
pub const EPISODIC_HOT_MONTHS: u32 = 24;

/// Children of the three monthly parents, resolved through `search_path` like every other query.
pub const LIST_PARTITIONS_SQL: &str = "\
SELECT c.relname::text AS name, pg_get_expr(c.relpartbound, c.oid) AS bound \
FROM pg_inherits i \
JOIN pg_class c ON c.oid = i.inhrelid \
WHERE i.inhparent IN (\
  to_regclass('memory_items_short_term'), \
  to_regclass('memory_items_episodic'), \
  to_regclass('memory_audit')) \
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Drop,
    NeedsArchive,
    Keep,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Partition {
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

pub fn parse_partition(name: &str, bound: &str) -> Result<Partition, &'static str> {
    let (kind, lower, upper) = month_from_name(name).ok_or("unexpected_name")?;
    match parse_bound(bound) {
        Some(b) if b == (lower, upper) => Ok(Partition {
            name: name.to_string(),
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

fn row_count<C: PgClient>(client: &mut C, name: &str) -> Result<i64, StoreError> {
    // Partitions carry no RLS of their own, so this sees every tenant's rows.
    let rows = client.query(&format!("SELECT count(*) AS n FROM \"{name}\""), &[])?;
    rows.first()
        .and_then(|r| r.get("n"))
        .and_then(Value::as_i64)
        .ok_or_else(|| StoreError::QueryFailed("row_count_missing".into()))
}

fn drop_partition<C: PgClient>(client: &mut C, name: &str) -> Result<i64, StoreError> {
    client.query("BEGIN", &[])?;
    let out = (|| {
        client.query(LOCK_TIMEOUT_SQL, &[])?;
        let rows = row_count(client, name)?;
        // No CASCADE: an unexpected dependent object must fail loudly.
        client.query(&format!("DROP TABLE \"{name}\" RESTRICT"), &[])?;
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
) -> Result<Report, StoreError> {
    let mut report = Report {
        dry_run,
        ..Report::default()
    };
    for row in client.query(LIST_PARTITIONS_SQL, &[])? {
        let text = |k: &str| row.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let name = text("name");
        let part = match parse_partition(&name, &text("bound")) {
            Ok(p) => p,
            Err(reason) => {
                report.skipped.push(json!({"name": name, "reason": reason}));
                continue;
            }
        };
        match decide(part.kind, part.upper, now) {
            Action::Keep => report.kept.push(name),
            Action::NeedsArchive => report.needs_archive.push(name),
            Action::Drop => {
                let result = if dry_run {
                    row_count(client, &name)
                } else {
                    drop_partition(client, &name)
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

    /// Catalog rows in, executed SQL out; optionally fails on a DROP of `fail_on`.
    #[derive(Default)]
    struct Fake {
        parts: Vec<(&'static str, &'static str)>,
        fail_on: Option<&'static str>,
        calls: Vec<String>,
    }

    impl PgClient for Fake {
        fn query(&mut self, sql: &str, _: &[Value]) -> Result<Vec<Value>, StoreError> {
            self.calls.push(sql.to_string());
            if sql == LIST_PARTITIONS_SQL {
                return Ok(self
                    .parts
                    .iter()
                    .map(|(n, b)| json!({"name": n, "bound": b}))
                    .collect());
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
        fn drops(&self) -> Vec<&String> {
            self.calls.iter().filter(|c| c.starts_with("DROP")).collect()
        }
    }

    const NOV: &str = "FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00')";
    const DEC: &str = "FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00')";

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
    fn name_allowlist_and_bounds_must_agree() {
        let ok = parse_partition("memory_items_short_term_2026_11", NOV).unwrap();
        assert_eq!(ok.upper, at("2026-12-01T00:00:00Z"));
        // December wraps the year; a non-UTC session prints the same instants differently.
        assert!(parse_partition("memory_audit_2026_12", DEC).is_ok());
        assert!(parse_partition(
            "memory_items_episodic_2026_11",
            "FOR VALUES FROM ('2026-11-01 09:00:00+09') TO ('2026-12-01 09:00:00+09')"
        )
        .is_ok());
        for bad in [
            "memory_items_long_term",
            "memory_items_short_term_2026_13",
            "memory_items_short_term_2026_1",
            "memory_items_short_term_2026_11_old",
            "memory_items_short_term_2026_11\"; DROP TABLE x; --",
            "memory_audit_+026_11",
        ] {
            assert_eq!(parse_partition(bad, NOV), Err("unexpected_name"), "{bad}");
        }
        assert_eq!(
            parse_partition("memory_items_short_term_2026_10", NOV),
            Err("bounds_mismatch")
        );
        assert_eq!(
            parse_partition("memory_items_short_term_2026_11", "DEFAULT"),
            Err("unexpected_bounds")
        );
    }

    #[test]
    fn drops_only_expired_and_reports_the_rest() {
        let mut c = Fake {
            parts: vec![
                ("memory_audit_2026_11", NOV),
                ("memory_items_episodic_2026_11", NOV),
                ("memory_items_short_term_2026_11", NOV),
                ("memory_items_short_term_2026_12", DEC),
                ("memory_items_short_term_scratch", NOV),
            ],
            ..Fake::default()
        };
        let r = run_ttl(&mut c, at("2026-12-22T00:00:00Z"), false).unwrap();
        assert_eq!(
            r.dropped,
            vec![json!({"name": "memory_items_short_term_2026_11", "kind": "short_term", "rows": 3})]
        );
        assert_eq!(
            c.drops(),
            vec!["DROP TABLE \"memory_items_short_term_2026_11\" RESTRICT"]
        );
        assert_eq!(r.kept.len(), 3);
        assert_eq!(r.skipped[0]["reason"], "unexpected_name");
        let begin = c.calls.iter().position(|s| s == "BEGIN").unwrap();
        assert_eq!(c.calls[begin + 1], LOCK_TIMEOUT_SQL);
        assert_eq!(c.calls.last().unwrap(), "COMMIT");
    }

    #[test]
    fn cold_episodic_is_never_dropped() {
        let mut c = Fake {
            parts: vec![("memory_items_episodic_2026_11", NOV)],
            ..Fake::default()
        };
        let r = run_ttl(&mut c, at("2030-01-01T00:00:00Z"), false).unwrap();
        assert_eq!(r.needs_archive, vec!["memory_items_episodic_2026_11"]);
        assert!(c.drops().is_empty());
    }

    #[test]
    fn dry_run_reports_without_dropping() {
        let mut c = Fake {
            parts: vec![("memory_items_short_term_2026_11", NOV)],
            ..Fake::default()
        };
        let r = run_ttl(&mut c, at("2026-12-22T00:00:00Z"), true).unwrap();
        assert_eq!(r.would_drop.len(), 1);
        assert!(r.dropped.is_empty() && c.drops().is_empty());
    }

    #[test]
    fn one_failure_rolls_back_and_does_not_stop_others() {
        let mut c = Fake {
            parts: vec![
                ("memory_audit_2026_11", NOV),
                ("memory_items_short_term_2026_11", NOV),
            ],
            fail_on: Some("memory_audit_2026_11"),
            ..Fake::default()
        };
        let r = run_ttl(&mut c, at("2028-01-01T00:00:00Z"), false).unwrap();
        assert_eq!(r.failed[0]["name"], "memory_audit_2026_11");
        assert_eq!(r.dropped[0]["name"], "memory_items_short_term_2026_11");
        assert!(c.calls.iter().any(|s| s == "ROLLBACK"));
    }
}
