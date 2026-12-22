//! aura-memory-ttl — CronJob one-shot (no always-on Deployment).
//! `AURA_TTL_DRY_RUN=1` lists what would be dropped and changes nothing (no event either).

use aura_memory::batch_event::{env_flag_or_exit, run_job};
use aura_memory::batch_payload::build_batch_payload;
use aura_memory::handlers::handle_ttl_request;
use aura_memory::{TTL_DONE_EVENT, TTL_ERROR_EVENT, TTL_TASK};
use chrono::Utc;
use serde_json::json;

fn main() {
    let dry_run = env_flag_or_exit("aura-memory-ttl", "AURA_TTL_DRY_RUN");
    // Partitions are shared by all tenants; the envelope tenant is only an identifier.
    let mut envelope = build_batch_payload(
        TTL_TASK,
        "00000000-0000-0000-0000-000000000000",
        Utc::now(),
    )
    .expect("ttl is a known batch subject");
    envelope["payload"]["dry_run"] = json!(dry_run);
    run_job(
        "aura-memory-ttl",
        dry_run,
        TTL_DONE_EVENT,
        TTL_ERROR_EVENT,
        |run_id| {
            envelope["payload"]["run_id"] = json!(run_id);
            handle_ttl_request(envelope.to_string().as_bytes())
        },
    )
}
