//! Completion events for CronJob one-shots (`aura.events.memory.*` · stream AURA_EVENTS).

use aura_nats::{connect, connect_options_insecure_for_lab};
use bytes::Bytes;
use std::time::Duration;

const PUBLISH_TIMEOUT: Duration = Duration::from_secs(15);

/// Publish and wait for the JetStream ack, so a lost event is visible to the caller.
pub fn publish_blocking(nats_url: &str, subject: &str, body: &str) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| format!("runtime: {e}"))?;
    rt.block_on(async {
        tokio::time::timeout(PUBLISH_TIMEOUT, async {
            let client = connect(nats_url, connect_options_insecure_for_lab())
                .await
                .map_err(|e| format!("connect: {e}"))?;
            let js = async_nats::jetstream::new(client);
            js.publish(subject.to_string(), Bytes::from(body.to_string()))
                .await
                .map_err(|e| format!("publish: {e}"))?
                .await
                .map_err(|e| format!("ack: {e}"))?;
            Ok(())
        })
        .await
        .map_err(|_| "timeout".to_string())?
    })
}

pub fn env_flag(name: &str) -> bool {
    matches!(std::env::var(name).as_deref(), Ok("1") | Ok("true"))
}

/// Log the result, publish the done/error event and exit (non-zero on failure).
pub fn finish_job(
    job: &str,
    result: Result<(u16, String), String>,
    dry_run: bool,
    done_event: &str,
    error_event: &str,
) -> ! {
    let (status, body) = match result {
        Ok(r) => r,
        Err(e) => {
            eprintln!("{job} error: {e}");
            std::process::exit(1);
        }
    };
    let ok = (200..400).contains(&status);
    eprintln!(
        "{job} {} status={status} body={body}",
        if ok { "ok" } else { "failed" }
    );
    if !dry_run {
        let subject = if ok { done_event } else { error_event };
        // The work is already done, so a lost event is a warning; the log line above is the record.
        match std::env::var("NATS_URL").ok().filter(|s| !s.is_empty()) {
            Some(url) => match publish_blocking(&url, subject, &body) {
                Ok(()) => eprintln!("{job} published {subject}"),
                Err(e) => eprintln!("{job} WARN event not published: {e}"),
            },
            None => eprintln!("{job} WARN event not published: NATS_URL unset"),
        }
    }
    std::process::exit(if ok { 0 } else { 1 })
}
