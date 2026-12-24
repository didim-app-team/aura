//! JetStream pull worker: one message at a time, finished exactly one way.
//!
//! | outcome | what happens |
//! |---|---|
//! | [`Outcome::Done`] | event on RESP_TOPIC, ack |
//! | [`Outcome::Rejected`] | event on ERROR_TOPIC, term: nothing about this message can be repaired |
//! | [`Outcome::Failed`] with `retry` | delivered again after the next of `retry_delays`; after the last one as below |
//! | [`Outcome::Failed`] | message to `aura.dlq.*` (deploy/docs/dlq-replay.md), event on ERROR_TOPIC, term |
//!
//! On SIGTERM the worker finishes the message it has, takes no other one and returns: during a rollout
//! the old version must not go on beside the new one.
//!
//! JetStream delivers at least once, so the handler must notice a message it has already finished.

use std::env;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use async_nats::jetstream::{
    self,
    consumer::{pull, AckPolicy, Consumer, DeliverPolicy},
    AckKind, Message,
};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};
use thiserror::Error;
use tokio::signal::unix::{signal, SignalKind};

/// One delivery of a message.
#[derive(Debug, Clone)]
pub struct Job {
    pub payload: Bytes,
    /// 1 for the first delivery.
    pub attempt: i64,
    /// `Failed { retry: true }` now means the DLQ.
    pub last: bool,
}

#[derive(Debug)]
pub enum Outcome {
    Done(Bytes),
    Rejected(Bytes),
    /// `error` goes to the log and the DLQ, `event` to ERROR_TOPIC when the message is given up.
    Failed { retry: bool, error: String, event: Bytes },
}

pub type HandlerFuture = Pin<Box<dyn Future<Output = Outcome> + Send>>;
pub type Handler = Box<dyn Fn(Job) -> HandlerFuture + Send + Sync>;

#[derive(Debug, Error)]
pub enum WorkerError {
    #[error("env_required:{0}")]
    EnvRequired(&'static str),
    #[error("env_invalid:{0}")]
    EnvInvalid(&'static str),
    #[error("nats:{0}")]
    Nats(String),
    #[error("handler_stuck")]
    HandlerStuck,
}

/// Covers a database failover or a short outage (about six minutes).
pub const DEFAULT_RETRY_S: &str = "10,60,300";

#[derive(Debug, Clone)]
pub struct WorkerConfig {
    pub nats_url: String,
    pub stream: String,
    pub subject: String,
    pub durable: String,
    pub resp_topic: String,
    pub error_topic: String,
    /// Pause before the second, third, … attempt.
    pub retry_delays: Vec<Duration>,
    /// Only for a consumer that does not exist yet; an existing one keeps its own.
    pub ack_wait: Duration,
    pub max_deliver: i64,
    pub max_ack_pending: i64,
}

fn parse_delays(s: &str) -> Option<Vec<Duration>> {
    s.split(',').map(|p| p.trim().parse().ok().map(Duration::from_secs)).collect()
}

impl WorkerConfig {
    pub fn from_env() -> Result<Self, WorkerError> {
        let need = |k: &'static str| env::var(k).map_err(|_| WorkerError::EnvRequired(k));
        let delays = env::var("AURA_TASK_RETRY_S").unwrap_or_else(|_| DEFAULT_RETRY_S.into());
        Ok(Self {
            nats_url: env::var("NATS_URL").unwrap_or_else(|_| "nats://127.0.0.1:4222".into()),
            stream: env::var("STREAM").unwrap_or_else(|_| "AURA_TASKS".into()),
            subject: need("TASK_SUBJECT")?,
            durable: need("DURABLE")?,
            resp_topic: need("RESP_TOPIC")?,
            error_topic: need("ERROR_TOPIC")?,
            retry_delays: parse_delays(&delays).ok_or(WorkerError::EnvInvalid("AURA_TASK_RETRY_S"))?,
            ack_wait: Duration::from_secs(60),
            max_deliver: 5,
            max_ack_pending: 32,
        })
    }
}

/// How often the handler may run. The server never delivers more often than `max_deliver`, and one
/// delivery is kept to put a message into the DLQ whose last attempt ended without a word.
fn attempts(retry_delays: usize, max_deliver: i64) -> i64 {
    let wanted = retry_delays as i64 + 1;
    if max_deliver <= 0 {
        wanted
    } else {
        wanted.min((max_deliver - 1).max(1))
    }
}

const PULL_WAIT: Duration = Duration::from_secs(5);
/// Failed pulls in a row before the program ends and Kubernetes starts it (and its consumer) anew.
const PULL_FAILURES: u32 = 30;
const PUBLISH_TRIES: u32 = 5;
/// When the DLQ cannot be written, the message stays where it is.
const DLQ_REDELIVER: Duration = Duration::from_secs(60);
/// A handler that takes this long hangs. The message is delivered again to the next process.
const HANDLER_LIMIT: Duration = Duration::from_secs(300);

struct Worker {
    cfg: WorkerConfig,
    handler: Handler,
    client: async_nats::Client,
    js: jetstream::Context,
    attempts: i64,
    heartbeat: Duration,
}

/// Connect and work until SIGTERM. An `Err` is meant to end the process.
pub async fn run_jetstream_worker(cfg: WorkerConfig, handler: Handler) -> Result<(), WorkerError> {
    let nats = |e: String| WorkerError::Nats(e);
    let mut term = signal(SignalKind::terminate()).map_err(|e| nats(format!("SIGTERM handler: {e}")))?;
    let stopping = Arc::new(AtomicBool::new(false));
    let stop = stopping.clone();
    tokio::spawn(async move {
        term.recv().await;
        stop.store(true, Ordering::SeqCst);
    });
    let client = aura_nats::connect_from_env(&cfg.nats_url).await.map_err(|e| nats(e.to_string()))?;
    let js = jetstream::new(client.clone());
    let consumer = ensure_consumer(&js, &cfg).await?;
    let config = &consumer.cached_info().config;
    let attempts = attempts(cfg.retry_delays.len(), config.max_deliver);
    let heartbeat = (config.ack_wait / 3).max(Duration::from_millis(100));
    eprintln!("jetstream-worker {} on {}: {attempts} attempts", cfg.durable, cfg.subject);
    let worker = Worker { cfg, handler, client, js, attempts, heartbeat };

    let mut failures = 0;
    while !stopping.load(Ordering::SeqCst) {
        // One at a time: a message that waits here would lose its ack_wait, and an attempt with it.
        let next = async {
            let mut batch = consumer.batch().max_messages(1).expires(PULL_WAIT).messages().await.map_err(|e| e.to_string())?;
            batch.next().await.transpose().map_err(|e| e.to_string())
        };
        match tokio::time::timeout(PULL_WAIT * 3, next).await {
            Ok(Ok(msg)) => {
                failures = 0;
                match msg {
                    // Came while the pull was ending: for the next process, at once.
                    Some(msg) if stopping.load(Ordering::SeqCst) => worker.settle(&msg, AckKind::Nak(None)).await,
                    Some(msg) => worker.process(msg).await?,
                    None => {}
                }
            }
            failed => {
                failures += 1;
                let why = failed.map_or_else(|_| "timeout".into(), |r| r.err().unwrap_or_default());
                eprintln!("jetstream-worker pull: {why}");
                if failures >= PULL_FAILURES {
                    return Err(nats(why));
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
    eprintln!("jetstream-worker {}: stopped", worker.cfg.durable);
    Ok(())
}

async fn ensure_consumer(js: &jetstream::Context, cfg: &WorkerConfig) -> Result<Consumer<pull::Config>, WorkerError> {
    let stream = js.get_stream(&cfg.stream).await.map_err(|e| WorkerError::Nats(format!("get_stream: {e}")))?;
    // Legacy Fission MQT may have left a push consumer.
    if let Ok(info) = stream.consumer_info(&cfg.durable).await {
        if info.config.deliver_subject.is_some() {
            let _ = stream.delete_consumer(&cfg.durable).await;
        }
    }
    let pull_cfg = pull::Config {
        durable_name: Some(cfg.durable.clone()),
        filter_subject: cfg.subject.clone(),
        ack_policy: AckPolicy::Explicit,
        deliver_policy: DeliverPolicy::All,
        max_deliver: cfg.max_deliver,
        ack_wait: cfg.ack_wait,
        max_ack_pending: cfg.max_ack_pending,
        ..Default::default()
    };
    stream
        .get_or_create_consumer(&cfg.durable, pull_cfg)
        .await
        .map_err(|e| WorkerError::Nats(format!("consumer: {e}")))
}

impl Worker {
    async fn process(&self, msg: Message) -> Result<(), WorkerError> {
        let (seq, delivered) = match msg.info() {
            Ok(i) => (i.stream_sequence, i.delivered),
            Err(e) => {
                eprintln!("jetstream-worker: not a JetStream message: {e}");
                return Ok(());
            }
        };
        let outcome = if delivered > self.attempts {
            // Every attempt died without a word, or the DLQ could not be written.
            let error = "no_result".to_string();
            let event = Bytes::from(json!({"error": error}).to_string());
            Outcome::Failed { retry: false, error, event }
        } else {
            self.run_handler(&msg, delivered).await?
        };
        match outcome {
            Outcome::Done(event) => {
                self.publish_event(&self.cfg.resp_topic, event).await;
                self.settle(&msg, AckKind::Ack).await;
            }
            Outcome::Rejected(event) => {
                self.publish_event(&self.cfg.error_topic, event).await;
                self.settle(&msg, AckKind::Term).await;
            }
            Outcome::Failed { retry: true, error, .. } if delivered < self.attempts => {
                let pause = self.cfg.retry_delays[delivered as usize - 1];
                eprintln!("jetstream-worker {}: message {seq} attempt {delivered}: {error}; again in {pause:?}", self.cfg.durable);
                self.settle(&msg, AckKind::Nak(Some(pause))).await;
            }
            Outcome::Failed { error, event, .. } => {
                let (subject, letter) = dead_letter(&msg.subject, &msg.payload, seq, delivered, &error);
                eprintln!("jetstream-worker {}: message {seq} -> {subject}: {error}", self.cfg.durable);
                let id = format!("dlq:{}:{seq}", self.cfg.stream);
                if let Err(e) = self.publish(&subject, letter.to_string().into(), Some(&id)).await {
                    // Never drop the only copy.
                    eprintln!("jetstream-worker: {subject}: {e}; message {seq} stays in {}", self.cfg.stream);
                    self.settle(&msg, AckKind::Nak(Some(DLQ_REDELIVER))).await;
                    return Ok(());
                }
                self.publish_event(&self.cfg.error_topic, event).await;
                self.settle(&msg, AckKind::Term).await;
            }
        }
        Ok(())
    }

    /// Runs the handler in its own task (it may block its thread) and keeps the message ours meanwhile.
    async fn run_handler(&self, msg: &Message, attempt: i64) -> Result<Outcome, WorkerError> {
        let job = Job { payload: msg.payload.clone(), attempt, last: attempt >= self.attempts };
        let mut work = tokio::spawn((self.handler)(job));
        let limit = tokio::time::sleep(HANDLER_LIMIT);
        tokio::pin!(limit);
        let mut tick = tokio::time::interval(self.heartbeat);
        loop {
            tokio::select! {
                done = &mut work => return Ok(done.unwrap_or_else(|_| {
                    let error = "handler_panicked".to_string();
                    let event = Bytes::from(json!({"error": error}).to_string());
                    Outcome::Failed { retry: true, error, event }
                })),
                _ = tick.tick() => {
                    let _ = msg.ack_with(AckKind::Progress).await;
                }
                () = &mut limit => return Err(WorkerError::HandlerStuck),
            }
        }
    }

    /// Waits for the server's word. If it never comes, the message is delivered again.
    async fn settle(&self, msg: &Message, kind: AckKind) {
        let Some(reply) = msg.reply.clone() else { return };
        for _ in 0..3 {
            match self.client.request(reply.clone(), kind.into()).await {
                Ok(_) => return,
                Err(e) => eprintln!("jetstream-worker ack: {e}"),
            }
        }
    }

    /// The work is already saved or given up: a lost event must not repeat it.
    async fn publish_event(&self, topic: &str, body: Bytes) {
        if let Err(e) = self.publish(topic, body, None).await {
            eprintln!("jetstream-worker publish {topic}: {e}");
        }
    }

    /// Until the stream has stored it.
    async fn publish(&self, subject: &str, body: Bytes, id: Option<&str>) -> Result<(), String> {
        let mut headers = async_nats::HeaderMap::new();
        if let Some(id) = id {
            headers.insert("Nats-Msg-Id", id);
        }
        let mut last = String::new();
        for i in 0..PUBLISH_TRIES {
            if i > 0 {
                tokio::time::sleep(Duration::from_secs(1 << (i - 1))).await;
            }
            let stored = async {
                let ack = self.js.publish_with_headers(subject.to_string(), headers.clone(), body.clone()).await;
                ack.map_err(|e| e.to_string())?.await.map_err(|e| e.to_string())
            };
            match tokio::time::timeout(Duration::from_secs(5), stored).await {
                Ok(Ok(_)) => return Ok(()),
                Ok(Err(e)) => last = e,
                Err(_) => last = "timeout".into(),
            }
        }
        Err(last)
    }
}

/// Subject and body as `dlq-replay.sh` and compliance.erase read them. `may_have_run: false`: the
/// handler notices finished work, so a replay is safe.
fn dead_letter(subject: &str, payload: &[u8], seq: u64, tries: i64, error: &str) -> (String, Value) {
    let text = String::from_utf8_lossy(payload);
    let original = serde_json::from_str(&text).ok().filter(|v: &Value| !v.is_null()).unwrap_or_else(|| json!(text));
    let id = original["id"].as_str().map_or_else(|| format!("task-{seq}"), str::to_string);
    (
        format!("aura.dlq.{}", subject.strip_prefix("aura.").unwrap_or(subject)),
        json!({
            "id": id,
            "src": subject,
            "tries": tries,
            "path": "term",
            "error": error,
            "may_have_run": false,
            "payload": original,
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attempts_leave_one_delivery_for_the_dlq() {
        assert_eq!(attempts(3, 5), 4);
        assert_eq!(attempts(3, 3), 2, "an older consumer allows fewer");
        assert_eq!(attempts(3, 1), 1);
        assert_eq!(attempts(3, -1), 4, "unlimited");
        assert_eq!(attempts(0, 5), 1);
    }

    #[test]
    fn delays_are_a_list_of_seconds() {
        assert_eq!(parse_delays(DEFAULT_RETRY_S).unwrap(), [10, 60, 300].map(Duration::from_secs));
        assert!(parse_delays("10,x").is_none());
        assert!(parse_delays("").is_none());
    }

    #[test]
    fn a_dead_letter_is_what_dlq_replay_reads() {
        let (subject, l) = dead_letter("aura.tasks.memory.capture", br#"{"id":"capture:r1","x":1}"#, 7, 4, "boom");
        assert_eq!(subject, "aura.dlq.tasks.memory.capture");
        assert_eq!(
            l,
            json!({"id": "capture:r1", "src": "aura.tasks.memory.capture", "tries": 4, "path": "term", "error": "boom",
                   "may_have_run": false, "payload": {"id": "capture:r1", "x": 1}})
        );
        let (_, l) = dead_letter("aura.tasks.x", b"{broken", 7, 1, "boom");
        assert_eq!((&l["id"], &l["payload"]), (&json!("task-7"), &json!("{broken")));
    }
}
