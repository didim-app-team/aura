//! aura-memory-capture — JetStream Deployment binary (topic LTM → persist).

use aura_js_worker::{run_jetstream_worker, Handler, Job, Outcome, WorkerConfig};
use aura_memory::capture::{capture_error_event, capture_message, Failure};
use bytes::Bytes;

/// A turn waits this many attempts for the LLM. Then it is saved with the deterministic summary: the
/// conversation itself matters more than how it is summarized.
const LLM_ATTEMPTS: i64 = 2;

fn capture(job: Job) -> Outcome {
    match capture_message(&job.payload, job.attempt < LLM_ATTEMPTS && !job.last) {
        Ok((_, body)) => Outcome::Done(body.into()),
        Err(e) => {
            let event = Bytes::from(capture_error_event(&job.payload, &e).to_string());
            match e.failure() {
                Failure::Discard => Outcome::Rejected(event),
                kind => Outcome::Failed { retry: kind == Failure::Temporary, error: e.to_string(), event },
            }
        }
    }
}

#[tokio::main]
async fn main() {
    let cfg = match WorkerConfig::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("aura-memory-capture env: {e}");
            std::process::exit(2);
        }
    };
    let handler: Handler = Box::new(|job| Box::pin(async move { capture(job) }));
    if let Err(e) = run_jetstream_worker(cfg, handler).await {
        eprintln!("aura-memory-capture fatal: {e}");
        std::process::exit(1);
    }
}
