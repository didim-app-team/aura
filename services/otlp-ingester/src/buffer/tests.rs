use super::*;
use crate::decode::tests::{request, span};
use crate::decode::decode_request;
use std::sync::Mutex;

#[derive(Clone, Default)]
struct Fake {
    writes: Arc<Mutex<Vec<usize>>>,
    delay: Duration,
    fail_first: Arc<Mutex<u32>>,
}

impl Sink for Fake {
    async fn write(&mut self, batches: Vec<Batch>) -> Result<(), String> {
        tokio::time::sleep(self.delay).await;
        {
            let mut f = self.fail_first.lock().unwrap();
            if *f > 0 {
                *f -= 1;
                return Err("pg down".into());
            }
        }
        self.writes.lock().unwrap().push(span_count(&batches));
        Ok(())
    }
}

fn batch(n: u8) -> Batch {
    let spans = (0..n).map(|i| span(1, i + 1, None, vec![])).collect();
    Batch { project: "t1".into(), spans: decode_request(&request(spans)) }
}

fn cfg(flush_spans: usize) -> Config {
    Config {
        flush_spans,
        flush_interval: Duration::from_millis(20),
        write_retries: 1,
        retry_backoff: Duration::from_millis(1),
    }
}

#[tokio::test]
async fn flushes_by_size_and_drains_on_close() {
    let (tx, rx) = mpsc::channel(16);
    let sink = Fake::default();
    let stats = Arc::new(Stats::default());
    let h = tokio::spawn(run_writer(rx, sink.clone(), cfg(4), stats.clone()));
    for _ in 0..3 {
        offer(&tx, batch(2), &stats);
    }
    drop(tx);
    h.await.unwrap();
    assert_eq!(sink.writes.lock().unwrap().iter().sum::<usize>(), 6);
    assert_eq!(stats.snapshot()[1], 6);
}

#[tokio::test]
async fn flushes_by_time() {
    let (tx, rx) = mpsc::channel(16);
    let sink = Fake::default();
    let stats = Arc::new(Stats::default());
    tokio::spawn(run_writer(rx, sink.clone(), cfg(1000), stats.clone()));
    offer(&tx, batch(1), &stats);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(*sink.writes.lock().unwrap(), vec![1]);
}

#[tokio::test]
async fn full_channel_drops_instead_of_blocking() {
    let (tx, rx) = mpsc::channel(1);
    let stats = Stats::default();
    offer(&tx, batch(3), &stats);
    offer(&tx, batch(2), &stats);
    assert_eq!(stats.snapshot()[0], 5);
    assert_eq!(stats.snapshot()[2], 2);
    drop(rx);
}

#[tokio::test]
async fn slow_sink_applies_back_pressure_to_the_channel() {
    let (tx, rx) = mpsc::channel(1);
    let sink = Fake { delay: Duration::from_millis(200), ..Default::default() };
    let stats = Arc::new(Stats::default());
    tokio::spawn(run_writer(rx, sink.clone(), cfg(2), stats.clone()));
    for _ in 0..20 {
        offer(&tx, batch(2), &stats);
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    let s = stats.snapshot();
    assert!(s[2] > 0, "expected drops when writer is busy: {s:?}");
}

#[tokio::test]
async fn write_failures_retry_then_drop() {
    let (tx, rx) = mpsc::channel(4);
    let sink = Fake { fail_first: Arc::new(Mutex::new(1)), ..Default::default() };
    let stats = Arc::new(Stats::default());
    let h = tokio::spawn(run_writer(rx, sink.clone(), cfg(1), stats.clone()));
    offer(&tx, batch(1), &stats);
    tokio::time::sleep(Duration::from_millis(30)).await;
    *sink.fail_first.lock().unwrap() = 5;
    offer(&tx, batch(1), &stats);
    drop(tx);
    h.await.unwrap();
    let s = stats.snapshot();
    assert_eq!((s[1], s[5]), (1, 1), "{s:?}");
}
