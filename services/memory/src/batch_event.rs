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
