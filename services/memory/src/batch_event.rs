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
