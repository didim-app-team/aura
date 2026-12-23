//! aura-memory-object-gc — CronJob one-shot (no always-on Deployment).
//! `AURA_OBJECT_GC_DRY_RUN=1` lists what would be deleted and changes nothing (no event either).

use aura_memory::batch_event::{env_flag_or_exit, run_job};
use aura_memory::batch_payload::build_batch_payload;
use aura_memory::handlers::handle_object_gc_request;
use aura_memory::{OBJECT_GC_DONE_EVENT, OBJECT_GC_ERROR_EVENT, OBJECT_GC_TASK};
use chrono::Utc;
use serde_json::json;

fn main() {
    let dry_run = env_flag_or_exit("aura-memory-object-gc", "AURA_OBJECT_GC_DRY_RUN");
    // Every tenant found in the bucket is processed; the envelope tenant is only an identifier.
    let mut envelope = build_batch_payload(
        OBJECT_GC_TASK,
        "00000000-0000-0000-0000-000000000000",
        Utc::now(),
    )
    .expect("object_gc is a known batch subject");
    envelope["payload"]["dry_run"] = json!(dry_run);
    run_job(
        "aura-memory-object-gc",
        dry_run,
        OBJECT_GC_DONE_EVENT,
        OBJECT_GC_ERROR_EVENT,
        |run_id| {
            envelope["payload"]["run_id"] = json!(run_id);
            handle_object_gc_request(envelope.to_string().as_bytes())
        },
    )
}
