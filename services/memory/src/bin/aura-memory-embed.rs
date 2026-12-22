//! aura-memory-embed — CronJob one-shot (no always-on Deployment): vectors for rows that have none.
//! `AURA_EMBED_DRY_RUN=1` counts them and changes nothing (no event either).

use aura_memory::batch_event::{env_flag_or_exit, run_job};
use aura_memory::batch_payload::build_batch_payload;
use aura_memory::handlers::handle_embed_request;
use aura_memory::{EMBED_DONE_EVENT, EMBED_ERROR_EVENT, EMBED_TASK};
use chrono::Utc;
use serde_json::json;

fn main() {
    let dry_run = env_flag_or_exit("aura-memory-embed", "AURA_EMBED_DRY_RUN");
    // Every tenant with rows is processed; the envelope tenant is only an identifier.
    let mut envelope = build_batch_payload(EMBED_TASK, "00000000-0000-0000-0000-000000000000", Utc::now())
        .expect("embed is a known batch subject");
    envelope["payload"]["dry_run"] = json!(dry_run);
    run_job("aura-memory-embed", dry_run, EMBED_DONE_EVENT, EMBED_ERROR_EVENT, |run_id| {
        envelope["payload"]["run_id"] = json!(run_id);
        handle_embed_request(envelope.to_string().as_bytes())
    })
}
