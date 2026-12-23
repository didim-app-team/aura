//! One NATS message → `offer`. Never blocks the subscriber.
//! `dropped_invalid` counts messages (spans of a bad message are unknown); other counters count spans.

use crate::buffer::{offer, Batch, Stats};
use crate::decode::{decode_payload, valid_project_name};
use std::sync::atomic::Ordering;
use tokio::sync::mpsc;

/// Header carrying the tenant id; becomes the Phoenix project name.
pub const PROJECT_HEADER: &str = "x-project-name";

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Offered(usize),
    Invalid,
    Paused(usize),
    Empty,
}

pub fn accept(
    project: Option<&str>,
    payload: &[u8],
    schema_ok: bool,
    tx: &mpsc::Sender<Batch>,
    stats: &Stats,
) -> Outcome {
    let Some(project) = project.filter(|p| valid_project_name(p)) else {
        stats.dropped_invalid.fetch_add(1, Ordering::Relaxed);
        return Outcome::Invalid;
    };
    let Ok(spans) = decode_payload(payload) else {
        stats.dropped_invalid.fetch_add(1, Ordering::Relaxed);
        return Outcome::Invalid;
    };
    let n = spans.len();
    if n == 0 {
        return Outcome::Empty;
    }
    if !schema_ok {
        Stats::add(&stats.received, n);
        Stats::add(&stats.dropped_paused, n);
        return Outcome::Paused(n);
    }
    offer(tx, Batch { project: project.into(), spans }, stats);
    Outcome::Offered(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::tests::{request, span};
    use prost::Message;

    fn payload() -> Vec<u8> {
        request(vec![span(1, 1, None, vec![]), span(1, 2, Some(1), vec![])]).encode_to_vec()
    }

    #[test]
    fn valid_message_is_offered() {
        let (tx, mut rx) = mpsc::channel(1);
        let stats = Stats::default();
        assert_eq!(accept(Some("tenant-a"), &payload(), true, &tx, &stats), Outcome::Offered(2));
        let b = rx.try_recv().unwrap();
        assert_eq!((b.project.as_str(), b.spans.len()), ("tenant-a", 2));
        assert_eq!(stats.snapshot(), [2, 0, 0, 0, 0, 0]);
    }

    #[test]
    fn missing_or_bad_project_and_garbage_are_invalid() {
        let (tx, mut rx) = mpsc::channel(1);
        let stats = Stats::default();
        assert_eq!(accept(None, &payload(), true, &tx, &stats), Outcome::Invalid);
        assert_eq!(accept(Some("a b"), &payload(), true, &tx, &stats), Outcome::Invalid);
        assert_eq!(accept(Some("t"), b"\xff\xff\xff", true, &tx, &stats), Outcome::Invalid);
        assert!(rx.try_recv().is_err());
        assert_eq!(stats.snapshot()[3], 3);
    }

    #[test]
    fn schema_mismatch_pauses_writes() {
        let (tx, mut rx) = mpsc::channel(1);
        let stats = Stats::default();
        assert_eq!(accept(Some("t"), &payload(), false, &tx, &stats), Outcome::Paused(2));
        assert!(rx.try_recv().is_err());
        assert_eq!(stats.snapshot(), [2, 0, 0, 0, 2, 0]);
    }

    #[test]
    fn empty_request_is_ignored() {
        let (tx, _rx) = mpsc::channel(1);
        let stats = Stats::default();
        assert_eq!(accept(Some("t"), &request(vec![]).encode_to_vec(), true, &tx, &stats), Outcome::Empty);
        assert_eq!(stats.snapshot(), [0; 6]);
    }
}
