//! aura-memory-ttl — CronJob one-shot (no always-on Deployment).
//! `AURA_TTL_DRY_RUN=1` lists what would be dropped and changes nothing (no event either).

use aura_memory::batch_event::publish_blocking;
use aura_memory::batch_payload::build_batch_payload;
use aura_memory::handlers::handle_ttl_request;
use aura_memory::{TTL_DONE_EVENT, TTL_ERROR_EVENT, TTL_TASK};
use chrono::Utc;
use serde_json::json;

fn main() {
    let dry_run = matches!(
        std::env::var("AURA_TTL_DRY_RUN").as_deref(),
        Ok("1") | Ok("true")
    );
    // Partitions are shared by all tenants; the envelope tenant is only an identifier.
    let tenant_id = std::env::var("TENANT_ID")
        .unwrap_or_else(|_| "00000000-0000-0000-0000-000000000000".into());
    let mut envelope = match build_batch_payload(TTL_TASK, &tenant_id, Utc::now()) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("aura-memory-ttl payload: {e}");
            std::process::exit(2);
        }
    };
    envelope["payload"]["dry_run"] = json!(dry_run);
    let (status, body) = match handle_ttl_request(envelope.to_string().as_bytes()) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("aura-memory-ttl error: {e}");
            std::process::exit(1);
        }
    };
    let ok = (200..400).contains(&status);
    eprintln!(
        "aura-memory-ttl {} status={status} body={body}",
        if ok { "ok" } else { "failed" }
    );
    if !dry_run {
        let subject = if ok { TTL_DONE_EVENT } else { TTL_ERROR_EVENT };
        // The drop already committed, so a lost event is a warning; the log line above is the record.
        match std::env::var("NATS_URL").ok().filter(|s| !s.is_empty()) {
            Some(url) => match publish_blocking(&url, subject, &body) {
                Ok(()) => eprintln!("aura-memory-ttl published {subject}"),
                Err(e) => eprintln!("aura-memory-ttl WARN event not published: {e}"),
            },
            None => eprintln!("aura-memory-ttl WARN event not published: NATS_URL unset"),
        }
    }
    if !ok {
        std::process::exit(1);
    }
}
