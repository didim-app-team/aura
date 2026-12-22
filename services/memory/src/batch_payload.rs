//! CronJob batch envelope builder (Node batch-payload.js parity).

use chrono::Utc;
use serde_json::{json, Value};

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
            // Like TTL: `archive::run_archive` reads the live catalog.
            Ok(json!({
                "id": format!("archive:{day}"),
                "type": "memory.archive",
                "tenant_id": tenant_id,
                "occurred_at": occurred,
                "payload": { "now": occurred }
            }))
        }
        "aura.tasks.memory.object_gc" => Ok(json!({
            "id": format!("object-gc:all:{day}"),
            "type": "memory.object_gc",
            "tenant_id": tenant_id,
            "occurred_at": occurred,
            "payload": { "now": occurred }
        })),
        // Runs hourly, so the id names the minute.
        "aura.tasks.memory.embed" => Ok(json!({
            "id": format!("embed:{}", now.format("%Y-%m-%dT%H:%M")),
            "type": "memory.embed",
            "tenant_id": tenant_id,
            "occurred_at": occurred,
            "payload": { "now": occurred }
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
    use chrono::TimeZone;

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
    fn partition_jobs_do_not_guess_partitions() {
        let now = Utc.with_ymd_and_hms(2026, 12, 22, 0, 0, 0).unwrap();
        for job in ["ttl", "archive"] {
            let env = build_batch_payload(&format!("aura.tasks.memory.{job}"), "t", now).unwrap();
            assert_eq!(env["id"], format!("{job}:2026-12-22"));
            assert!(env["payload"].get("partitions").is_none());
        }
    }
}
