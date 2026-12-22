//! JetStream side: message sweep, wake-up subscription, event publishing.

use crate::events::EventStore;
use async_nats::jetstream::{
    self,
    consumer::{pull, AckPolicy},
    stream::{LastRawMessageErrorKind, Stream},
    Context,
};
use aura_memory::batch_event::Publisher;
use aura_nats::{connect, connect_options_insecure_for_lab};
use futures_util::StreamExt;
use std::time::Duration;
use tokio::runtime::Runtime;

/// Every stream that may hold conversation text.
const STREAMS: &[&str] = &["AURA_EVENTS", "AURA_TASKS", "AURA_DLQ"];
const PARALLEL_READS: usize = 64;

pub struct Nats {
    rt: Runtime,
    js: Context,
}

impl Nats {
    pub fn connect(url: &str) -> Result<Self, String> {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| e.to_string())?;
        let client = rt
            .block_on(connect(url, connect_options_insecure_for_lab()))
            .map_err(|e| format!("connect: {e}"))?;
        Ok(Self { rt, js: jetstream::new(client) })
    }

    /// Wait for a wake-up message or the timeout. Its content is ignored on purpose: the bus is not
    /// authenticated, so what to erase is only ever read from approved requests in the database.
    pub fn wait(&self, durable: &str, subject: &str, timeout: Duration) -> Result<(), String> {
        self.rt.block_on(async {
            let err = |e: &dyn std::fmt::Display| format!("wake-up: {e}");
            let stream = self.js.get_stream("AURA_TASKS").await.map_err(|e| err(&e))?;
            let consumer = stream
                .get_or_create_consumer(
                    durable,
                    pull::Config {
                        durable_name: Some(durable.into()),
                        filter_subject: subject.into(),
                        ack_policy: AckPolicy::Explicit,
                        ..Default::default()
                    },
                )
                .await
                .map_err(|e| err(&e))?;
            let mut batch = consumer
                .batch()
                .max_messages(1)
                .expires(timeout)
                .messages()
                .await
                .map_err(|e| err(&e))?;
            while let Some(m) = batch.next().await {
                m.map_err(|e| err(&e))?.ack().await.map_err(|e| err(&e))?;
            }
            Ok(())
        })
    }
}

impl EventStore for Nats {
    fn sweep(&self, theirs: &mut dyn FnMut(&str, &[u8]) -> bool) -> Result<usize, String> {
        let mut deleted = 0;
        for name in STREAMS {
            self.rt.block_on(async {
                let stream: Stream = self.js.get_stream(*name).await.map_err(|e| format!("{name}: {e}"))?;
                let state = stream.get_info().await.map_err(|e| format!("{name}: {e}"))?.state;
                if state.messages == 0 {
                    return Ok::<_, String>(());
                }
                let mut reads = futures_util::stream::iter(state.first_sequence..=state.last_sequence)
                    .map(|seq| {
                        let stream = &stream;
                        async move { stream.get_raw_message(seq).await }
                    })
                    .buffered(PARALLEL_READS);
                while let Some(read) = reads.next().await {
                    let m = match read {
                        Ok(m) => m,
                        // Expired, consumed or already deleted.
                        Err(e) if e.kind() == LastRawMessageErrorKind::NoMessageFound => continue,
                        Err(e) => return Err(format!("{name}: {e}")),
                    };
                    if theirs(&m.subject, &m.payload) {
                        match stream.delete_message(m.sequence).await {
                            Ok(_) => deleted += 1,
                            // A queued task may be consumed between the read and the delete.
                            Err(_) if matches!(stream.get_raw_message(m.sequence).await,
                                Err(e) if e.kind() == LastRawMessageErrorKind::NoMessageFound) => {}
                            Err(e) => return Err(format!("{name}: delete {e}")),
                        }
                    }
                }
                Ok(())
            })?;
        }
        Ok(deleted)
    }
}

impl Publisher for Nats {
    fn publish(&self, subject: &str, id: &str, body: &str) -> Result<(), String> {
        self.rt.block_on(async {
            let mut headers = async_nats::HeaderMap::new();
            headers.insert("Nats-Msg-Id", id);
            tokio::time::timeout(Duration::from_secs(15), async {
                self.js
                    .publish_with_headers(subject.to_string(), headers, body.to_string().into())
                    .await
                    .map_err(|e| format!("publish: {e}"))?
                    .await
                    .map_err(|e| format!("ack: {e}"))
            })
            .await
            .map_err(|_| "publish: timeout".to_string())??;
            Ok(())
        })
    }
}
