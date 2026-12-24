//! Reads the JSON body of a request. Images make it large, so its size is limited, and so is how much of
//! large bodies the process holds at once: the pod's memory limit depends on both (DESIGN.md).

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{header::CONTENT_LENGTH, HeaderMap};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::ChatResult;

const MIB: usize = 1024 * 1024;
/// The most that Chat lets a user attach, 10 files of 5 MiB, is 67 MiB in base64. The rest is for the text.
pub const MAX_CHAT_BYTES: usize = 72 * MIB;
pub const MAX_EMBEDDINGS_BYTES: usize = 2 * MIB;
/// Smaller bodies do not count, so they never wait behind large ones.
const LARGE_BYTES: usize = 2 * MIB;
const MAX_LARGE_BYTES_HELD: usize = 2 * MAX_CHAT_BYTES;
/// Shorter than the callers' own timeout, so that they get the reason.
const WAIT: Duration = Duration::from_secs(20);
const READ: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct BodyReader {
    room: Arc<Semaphore>,
}

/// A body and its share of the memory, given back when the last user of the body is done.
pub struct Request {
    pub body: Value,
    _room: Option<OwnedSemaphorePermit>,
}

fn refuse(status: u16, body: Value) -> ChatResult {
    ChatResult { status, body }
}

impl Default for BodyReader {
    fn default() -> Self {
        Self { room: Arc::new(Semaphore::new(MAX_LARGE_BYTES_HELD)) }
    }
}

impl BodyReader {
    pub async fn read(&self, headers: &HeaderMap, body: Body, max: usize) -> Result<Arc<Request>, ChatResult> {
        let length = headers.get(CONTENT_LENGTH).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok());
        let size: usize = length.unwrap_or(max);
        let result = if size > max {
            Err(refuse(413, json!({"error": "request_too_large", "max_bytes": max})))
        } else if size > LARGE_BYTES {
            let room = self.room.clone().acquire_many_owned(size as u32);
            match tokio::time::timeout(WAIT, room).await {
                Ok(Ok(room)) => Ok(Some(room)),
                _ => Err(refuse(503, json!({"error": "overloaded"}))),
            }
        } else {
            Ok(None)
        };
        let mut body = body.into_data_stream();
        let room = match result {
            Ok(room) => room,
            Err(refused) => {
                // Many clients see only a broken connection when the answer comes before they sent it all.
                let _ = tokio::time::timeout(READ, async { while let Some(Ok(_)) = body.next().await {} }).await;
                return Err(refused);
            }
        };
        let read = async {
            let mut bytes = Vec::with_capacity(length.unwrap_or(0));
            let mut too_large = false;
            while let Some(chunk) = body.next().await {
                let chunk = chunk.map_err(|_| refuse(400, json!({"error": "request_incomplete"})))?;
                too_large |= bytes.len() + chunk.len() > max;
                if too_large {
                    bytes = Vec::new();
                } else {
                    bytes.extend_from_slice(&chunk);
                }
            }
            if too_large {
                return Err(refuse(413, json!({"error": "request_too_large", "max_bytes": max})));
            }
            Ok(bytes)
        };
        let bytes = tokio::time::timeout(READ, read)
            .await
            .unwrap_or_else(|_| Err(refuse(408, json!({"error": "request_timeout"}))))?;
        // Not the parser's message: it may quote the body.
        let body = serde_json::from_slice(&bytes).map_err(|_| refuse(400, json!({"error": "invalid_json"})))?;
        Ok(Arc::new(Request { body, _room: room }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn read(reader: &BodyReader, length: Option<usize>, chunks: Vec<&'static str>, max: usize) -> Result<Arc<Request>, ChatResult> {
        let mut headers = HeaderMap::new();
        if let Some(n) = length {
            headers.insert(CONTENT_LENGTH, n.into());
        }
        let chunks = chunks.into_iter().map(Ok::<_, std::io::Error>);
        reader.read(&headers, Body::from_stream(futures_util::stream::iter(chunks)), max).await
    }

    #[tokio::test]
    async fn sizes_are_checked_with_and_without_a_length() {
        let r = BodyReader::default();
        assert_eq!(read(&r, Some(7), vec!["{\"a\":", "1}"], 7).await.unwrap().body, json!({"a": 1}));
        for length in [Some(8), None] {
            let e = read(&r, length, vec!["{\"a\":", "12}"], 7).await.err().unwrap();
            assert_eq!((e.status, e.body), (413, json!({"error": "request_too_large", "max_bytes": 7})));
        }
        let e = read(&r, None, vec!["secret"], 7).await.err().unwrap();
        assert_eq!((e.status, e.body), (400, json!({"error": "invalid_json"})));
    }

    #[tokio::test(start_paused = true)]
    async fn large_bodies_wait_for_room_and_small_ones_do_not() {
        let r = BodyReader::default();
        let half = Some(MAX_CHAT_BYTES);
        let first = read(&r, half, vec!["1"], MAX_CHAT_BYTES).await.unwrap();
        let _second = read(&r, half, vec!["1"], MAX_CHAT_BYTES).await.unwrap();
        assert!(read(&r, Some(1), vec!["1"], MAX_CHAT_BYTES).await.is_ok());
        let e = read(&r, half, vec!["1"], MAX_CHAT_BYTES).await.err().unwrap();
        assert_eq!((e.status, e.body), (503, json!({"error": "overloaded"})));
        let last_user = first.clone();
        drop(first);
        assert_eq!(r.room.available_permits(), 0);
        drop(last_user);
        assert!(read(&r, half, vec!["1"], MAX_CHAT_BYTES).await.is_ok());
    }
}
