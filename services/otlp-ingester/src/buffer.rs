//! Bounded channel + double buffer. Memory is capped at `channel capacity + 2 buffers`.
//! The subscriber only `try_send`s; when the channel is full the batch is dropped and counted.

use crate::decode::SpanRow;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

/// Spans of one NATS message — one tenant (= Phoenix project).
#[derive(Debug, Clone, PartialEq)]
pub struct Batch {
    pub project: String,
    pub spans: Vec<SpanRow>,
}

pub trait Sink: Send + 'static {
    fn write(&mut self, batches: Vec<Batch>) -> impl Future<Output = Result<(), String>> + Send;
}

#[derive(Debug, Default)]
pub struct Stats {
    pub received: AtomicU64,
    pub written: AtomicU64,
    pub dropped_full: AtomicU64,
    pub dropped_invalid: AtomicU64,
    pub dropped_paused: AtomicU64,
    pub dropped_write: AtomicU64,
}

impl Stats {
    pub fn add(counter: &AtomicU64, n: usize) {
        counter.fetch_add(n as u64, Ordering::Relaxed);
    }

    pub fn snapshot(&self) -> [u64; 6] {
        [
            &self.received,
            &self.written,
            &self.dropped_full,
            &self.dropped_invalid,
            &self.dropped_paused,
            &self.dropped_write,
        ]
        .map(|c| c.load(Ordering::Relaxed))
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Config {
    pub flush_spans: usize,
    pub flush_interval: Duration,
    pub write_retries: u32,
    pub retry_backoff: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            flush_spans: 1000,
            flush_interval: Duration::from_secs(1),
            write_retries: 2,
            retry_backoff: Duration::from_millis(200),
        }
    }
}

/// Subscriber side: never blocks.
pub fn offer(tx: &mpsc::Sender<Batch>, batch: Batch, stats: &Stats) {
    let n = batch.spans.len();
    Stats::add(&stats.received, n);
    if tx.try_send(batch).is_err() {
        Stats::add(&stats.dropped_full, n);
    }
}

fn span_count(buf: &[Batch]) -> usize {
    buf.iter().map(|b| b.spans.len()).sum()
}

async fn flush<S: Sink>(mut sink: S, buf: Vec<Batch>, cfg: Config, stats: Arc<Stats>) -> S {
    let n = span_count(&buf);
    let mut attempt = 0;
    loop {
        match sink.write(buf.clone()).await {
            Ok(()) => {
                Stats::add(&stats.written, n);
                return sink;
            }
            Err(e) if attempt >= cfg.write_retries => {
                eprintln!("aura-otlp-ingester write dropped spans={n}: {e}");
                Stats::add(&stats.dropped_write, n);
                return sink;
            }
            Err(_) => {
                attempt += 1;
                tokio::time::sleep(cfg.retry_backoff).await;
            }
        }
    }
}

/// Writer: fills one buffer while the other is being written. Returns when the channel closes
/// and everything received has been flushed.
pub async fn run_writer<S: Sink>(mut rx: mpsc::Receiver<Batch>, sink: S, cfg: Config, stats: Arc<Stats>) {
    let mut filling: Vec<Batch> = Vec::new();
    let mut idle: Option<S> = Some(sink);
    let mut in_flight: Option<tokio::task::JoinHandle<S>> = None;
    let mut ticker = tokio::time::interval(cfg.flush_interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut closed = false;
    let mut tick_due = false;

    loop {
        if let Some(sink) = idle.take() {
            let ready = span_count(&filling) >= cfg.flush_spans || ((tick_due || closed) && !filling.is_empty());
            if ready {
                let buf = std::mem::take(&mut filling);
                in_flight = Some(tokio::spawn(flush(sink, buf, cfg, stats.clone())));
                tick_due = false;
            } else if closed {
                return;
            } else {
                idle = Some(sink);
            }
        }
        // Back-pressure: a full filling buffer stops reading, so the channel fills and offers drop.
        let can_read = !closed && span_count(&filling) < cfg.flush_spans;
        tokio::select! {
            msg = rx.recv(), if can_read => match msg {
                Some(b) => filling.push(b),
                None => closed = true,
            },
            done = async { in_flight.as_mut().unwrap().await }, if in_flight.is_some() => {
                in_flight = None;
                idle = Some(done.expect("flush task panicked"));
            },
            _ = ticker.tick() => tick_due = true,
        }
    }
}

#[cfg(test)]
mod tests;
