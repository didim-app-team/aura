//! JetStream side: message sweep, wake-up subscription, event publishing.

use crate::events::{EventStore, Message};
use async_nats::jetstream::{
    self,
    consumer::{pull, AckPolicy},
    stream::{LastRawMessageErrorKind, Stream},
    Context,
};
use aura_memory::batch_event::Publisher;
use aura_nats::{connect, connect_options_insecure_for_lab};
use chrono::DateTime;
use futures_util::StreamExt;
use std::time::Duration;
use tokio::runtime::Runtime;

/// Every stream that may hold conversation text.
const STREAMS: &[&str] = &["AURA_EVENTS", "AURA_TASKS", "AURA_DLQ"];
const PAGE: u64 = 500;
const PARALLEL_READS: usize = 16;
/// Between pages, so that live traffic keeps most of the server (compliance-erase.md «부하»).
const PAUSE: Duration = Duration::from_millis(20);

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

impl Nats {
    fn stream(&self, name: &str) -> Result<Stream, String> {
        self.rt.block_on(self.js.get_stream(name)).map_err(|e| format!("{name}: {e}"))
    }
}

fn gone(e: &async_nats::jetstream::stream::LastRawMessageError) -> bool {
    e.kind() == LastRawMessageErrorKind::NoMessageFound
}

impl EventStore for Nats {
    fn streams(&self) -> &'static [&'static str] {
        STREAMS
    }

    fn last_seq(&self, name: &str) -> Result<u64, String> {
        let stream = self.stream(name)?;
        let info = self.rt.block_on(stream.get_info()).map_err(|e| format!("{name}: {e}"))?;
        Ok(if info.state.messages == 0 { 0 } else { info.state.last_sequence })
    }

    fn read(&self, name: &str, from: u64, end: u64) -> Result<(Vec<Message>, Option<u64>), String> {
        let stream = self.stream(name)?;
        let page = self.rt.block_on(async {
            // Jump over expired and consumed ranges: a work queue can be millions of numbers long and empty.
            let first = match stream.get_first_raw_message_by_subject(">", from).await {
                Ok(m) => m.sequence,
                Err(e) if gone(&e) => return Ok((vec![], None)),
                Err(e) => return Err(format!("{name}: {e}")),
            };
            if first > end {
                return Ok((vec![], None));
            }
            let last = end.min(first + PAGE - 1);
            let stream = &stream;
            let mut reads = futures_util::stream::iter(first..=last)
                .map(|seq| async move { stream.get_raw_message(seq).await })
                .buffered(PARALLEL_READS);
            let mut out = Vec::new();
            while let Some(read) = reads.next().await {
                match read {
                    Ok(m) => out.push(Message {
                        seq: m.sequence,
                        subject: m.subject.to_string(),
                        time: DateTime::from_timestamp(m.time.unix_timestamp(), m.time.nanosecond())
                            .ok_or_else(|| format!("{name}: message without a time"))?,
                        data: m.payload.to_vec(),
                    }),
                    Err(e) if gone(&e) => {}
                    Err(e) => return Err(format!("{name}: {e}")),
                }
            }
            Ok((out, (last < end).then_some(last + 1)))
        })?;
        std::thread::sleep(PAUSE);
        Ok(page)
    }

    fn delete(&self, name: &str, seq: u64) -> Result<(), String> {
        let stream = self.stream(name)?;
        self.rt.block_on(async {
            match stream.delete_message(seq).await {
                Ok(_) => Ok(()),
                // A queued task may be consumed between the read and the delete.
                Err(e) => match stream.get_raw_message(seq).await {
                    Err(m) if gone(&m) => Ok(()),
                    _ => Err(format!("{name}: delete {e}")),
                },
            }
        })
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
