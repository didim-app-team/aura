//! Completion events for CronJob one-shots (`aura.events.memory.*` · stream AURA_EVENTS).

use crate::job_runs;
use crate::sqlx_client::{open_pg_client, OpenClient};
use aura_nats::{connect, connect_options_insecure_for_lab};
use bytes::Bytes;
use serde_json::{json, Value};
use std::time::Duration;

const PUBLISH_TIMEOUT: Duration = Duration::from_secs(15);

pub trait Publisher {
    /// `id` = `Nats-Msg-Id`: JetStream drops a repeat inside its duplicate window.
    fn publish(&self, subject: &str, id: &str, body: &str) -> Result<(), String>;
}

pub struct NatsUrl(pub String);

impl Publisher for NatsUrl {
    /// Waits for the JetStream ack, so a lost event is visible to the caller.
    fn publish(&self, subject: &str, id: &str, body: &str) -> Result<(), String> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| format!("runtime: {e}"))?;
        rt.block_on(async {
            tokio::time::timeout(PUBLISH_TIMEOUT, async {
                let client = connect(&self.0, connect_options_insecure_for_lab())
                    .await
                    .map_err(|e| format!("connect: {e}"))?;
                let js = async_nats::jetstream::new(client);
                let mut headers = async_nats::HeaderMap::new();
                headers.insert("Nats-Msg-Id", id);
                js.publish_with_headers(subject.to_string(), headers, Bytes::from(body.to_string()))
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
}

/// `None` = unset. Anything that is not clearly on or off is an error, including an empty value.
fn parse_flag(value: Option<&str>) -> Result<bool, String> {
    let Some(raw) = value else { return Ok(false) };
    match raw.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Ok(true),
        "0" | "false" | "no" | "off" => Ok(false),
        _ => Err(format!("invalid value {raw:?} (use 1/true/yes/on or 0/false/no/off)")),
    }
}

/// Read a safety switch. A value we cannot understand exits (2) before any work: someone who meant
/// "dry run" must never get a real one.
pub fn env_flag_or_exit(job: &str, name: &str) -> bool {
    let value = std::env::var_os(name).map(|v| v.to_string_lossy().into_owned());
    parse_flag(value.as_deref()).unwrap_or_else(|e| {
        eprintln!("{job} error: {name}: {e}; nothing was done");
        std::process::exit(2)
    })
}

/// Run one batch job and exit (non-zero on failure). A real run is recorded in `job_runs` first —
/// if that fails, no work is done — and its event is sent from there, together with earlier unsent
/// ones. A dry run records and publishes nothing. `work` gets the run id (`None` in a dry run).
pub fn run_job(
    job: &str,
    dry_run: bool,
    done_event: &str,
    error_event: &str,
    work: impl FnOnce(Option<&str>) -> Result<(u16, String), String>,
) -> ! {
    let fail = |e: String| -> ! {
        eprintln!("{job} error: {e}");
        std::process::exit(1)
    };
    let (mut pg, run_id) = if dry_run {
        (None, None)
    } else {
        let mut pg = match open_pg_client() {
            Ok(OpenClient::Live(c)) => c,
            Ok(OpenClient::Lab(_)) => fail("database_not_configured; nothing was done".into()),
            Err(e) => fail(format!("{e}; nothing was done")),
        };
        let id = job_runs::start(&mut pg, job, error_event)
            .unwrap_or_else(|e| fail(format!("job history: {e}; nothing was done")));
        (Some(pg), Some(id))
    };
    let (status, body) = work(run_id.as_deref())
        .unwrap_or_else(|e| (500, json!({"payload": {"error": e}}).to_string()));
    let ok = (200..400).contains(&status);
    eprintln!(
        "{job} {} status={status} body={body}",
        if ok { "ok" } else { "failed" }
    );
    if let (Some(pg), Some(id)) = (pg.as_mut(), run_id.as_deref()) {
        let mut event: Value = serde_json::from_str(&body).unwrap_or_else(|_| json!({}));
        event["run_id"] = json!(id);
        let subject = if ok { done_event } else { error_event };
        if let Err(e) = job_runs::finish(pg, id, ok, &event["payload"], subject, &event) {
            fail(format!("result not recorded: {e}"));
        }
        let sent = match std::env::var("NATS_URL").ok().filter(|s| !s.is_empty()) {
            Some(url) => job_runs::publish_pending(pg, &NatsUrl(url)),
            None => Err("NATS_URL unset".into()),
        };
        match sent {
            Ok(n) => eprintln!("{job} published {n} event(s)"),
            Err(e) => eprintln!("{job} WARN event kept for the next run: {e}"),
        }
    }
    std::process::exit(if ok { 0 } else { 1 })
}

#[cfg(test)]
mod tests {
    use super::parse_flag;

    #[test]
    fn flag_is_normalized_and_never_guesses() {
        assert_eq!(parse_flag(None), Ok(false));
        for on in ["1", "true", "TRUE", " True\n", "yes", "ON"] {
            assert_eq!(parse_flag(Some(on)), Ok(true), "{on:?}");
        }
        for off in ["0", "false", " False ", "no", "OFF"] {
            assert_eq!(parse_flag(Some(off)), Ok(false), "{off:?}");
        }
        for bad in ["", " ", "ture", "2", "dry", "\"true\"", "\u{fffd}"] {
            assert!(parse_flag(Some(bad)).is_err(), "{bad:?}");
        }
    }
}
