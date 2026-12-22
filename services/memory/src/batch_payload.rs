//! CronJob batch envelope builder (Node batch-payload.js parity).

use chrono::{Datelike, TimeZone, Utc};
use serde_json::{json, Value};

fn utc_month_start(d: chrono::DateTime<Utc>) -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(d.year(), d.month(), 1, 0, 0, 0)
        .single()
        .unwrap()
}

fn add_utc_months(d: chrono::DateTime<Utc>, n: i32) -> chrono::DateTime<Utc> {
    let mut y = d.year();
    let mut m = d.month() as i32 + n;
    while m > 12 {
        m -= 12;
        y += 1;
    }
    while m < 1 {
        m += 12;
        y -= 1;
    }
    Utc.with_ymd_and_hms(y, m as u32, 1, 0, 0, 0)
        .single()
        .unwrap()
}

fn month_label(d: chrono::DateTime<Utc>) -> String {
    format!("{}_{:02}", d.year(), d.month())
}

/// Cold `episodic` months for the archive job.
fn cold_episodic_partitions(
    hot_months: i32,
    lookback_months: i32,
    now: chrono::DateTime<Utc>,
) -> Vec<Value> {
    let cutoff = add_utc_months(utc_month_start(now), -hot_months);
    let mut out = Vec::new();
    let mut cursor = add_utc_months(utc_month_start(now), -lookback_months);
    let end = utc_month_start(now);
    while cursor < end {
        let upper = add_utc_months(cursor, 1);
        if upper <= cutoff {
            out.push(json!({
                "name": format!("memory_items_episodic_{}", month_label(cursor)),
                "upper_bound": upper.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            }));
        }
        cursor = add_utc_months(cursor, 1);
    }
    out
}

pub fn build_batch_payload(subject: &str, tenant_id: &str, now: chrono::DateTime<Utc>) -> Result<Value, String> {
    let day = now.format("%Y-%m-%d").to_string();
    let occurred = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    match subject {
        "aura.tasks.memory.ttl" => {
            // Partitions are read from the live catalog (`ttl::run_ttl`), not listed here.
            Ok(json!({
                "id": format!("ttl:{day}"),
                "type": "memory.ttl",
                "tenant_id": tenant_id,
                "occurred_at": occurred,
                "payload": { "now": occurred }
            }))
        }
        "aura.tasks.memory.archive" => {
            let partitions: Vec<Value> = cold_episodic_partitions(24, 36, now)
                .into_iter()
                .map(|p| {
                    json!({
                        "name": p["name"],
                        "upper_bound": p["upper_bound"],
                        "row_count": 0,
                        "object_exists": false
                    })
                })
                .collect();
            Ok(json!({
                "id": format!("archive:{day}"),
                "type": "memory.archive",
                "tenant_id": tenant_id,
                "occurred_at": occurred,
                "payload": { "now": occurred, "partitions": partitions }
            }))
        }
        "aura.tasks.memory.object_gc" => Ok(json!({
            "id": format!("object-gc:{tenant_id}:{day}"),
            "type": "memory.object_gc",
            "tenant_id": tenant_id,
            "occurred_at": occurred,
            "payload": { "now": occurred, "limit": 100 }
        })),
        "aura.tasks.memory.consolidate" => Ok(json!({
            "id": format!("consolidate:{tenant_id}:{day}"),
            "type": "memory.consolidate",
            "tenant_id": tenant_id,
            "occurred_at": occurred,
            "payload": {
                "item_id": "00000000-0000-4000-8000-000000000001",
                "created_at": occurred,
                "from_type": "short_term",
                "to_type": "episodic",
                "reason": "session_boundary"
            }
        })),
        _ => Err(format!("unsupported_subject:{subject}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consolidate_payload_shape() {
        let now = Utc.with_ymd_and_hms(2026, 11, 28, 0, 0, 0).unwrap();
        let env = build_batch_payload(
            "aura.tasks.memory.consolidate",
            "00000000-0000-0000-0000-000000000000",
            now,
        )
        .unwrap();
        assert_eq!(env["type"], "memory.consolidate");
        assert_eq!(env["payload"]["reason"], "session_boundary");
    }

    #[test]
    fn ttl_payload_does_not_guess_partitions() {
        let now = Utc.with_ymd_and_hms(2026, 12, 22, 0, 0, 0).unwrap();
        let env = build_batch_payload("aura.tasks.memory.ttl", "t", now).unwrap();
        assert_eq!(env["id"], "ttl:2026-12-22");
        assert!(env["payload"].get("partitions").is_none());
    }

    #[test]
    fn archive_payload_lists_only_cold_episodic_months() {
        let now = Utc.with_ymd_and_hms(2026, 12, 22, 0, 0, 0).unwrap();
        let env = build_batch_payload("aura.tasks.memory.archive", "t", now).unwrap();
        let parts = env["payload"]["partitions"].as_array().unwrap();
        assert_eq!(parts.last().unwrap()["name"], "memory_items_episodic_2024_11");
    }
}
