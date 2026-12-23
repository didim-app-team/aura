//! Where quota counters live: JetStream KV in the running Gateway, memory in unit tests.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use async_nats::jetstream::{self, kv};
use tokio::sync::Mutex;

use crate::rate_limit::QuotaState;

pub const QUOTA_BUCKET: &str = "aura_quota";
/// An untouched entry equals a full bucket with no runs, so it can go. Must stay above
/// `RUN_EXPIRY_MS`: every acquire rewrites the entry, so its runs are gone before it is.
pub const QUOTA_ENTRY_MAX_AGE: Duration = Duration::from_secs(3600);

#[derive(Debug, Clone)]
pub(crate) struct KvEntry {
    pub value: QuotaState,
    pub revision: u64,
}

/// The store did not answer, or answered with something unusable. Never "no limit".
#[derive(Debug)]
pub(crate) struct KvUnavailable(pub String);

#[derive(Default)]
pub struct MemoryKv {
    inner: Mutex<HashMap<String, KvEntry>>,
}

impl MemoryKv {
    pub fn new() -> Self {
        Self::default()
    }

    async fn get(&self, key: &str) -> Option<KvEntry> {
        self.inner.lock().await.get(key).cloned()
    }

    async fn cas(&self, key: &str, expected_revision: u64, value: QuotaState) -> bool {
        let mut map = self.inner.lock().await;
        let cur_rev = map.get(key).map(|e| e.revision).unwrap_or(0);
        if cur_rev != expected_revision {
            return false;
        }
        map.insert(
            key.to_string(),
            KvEntry {
                value,
                revision: expected_revision + 1,
            },
        );
        true
    }
}

/// `js: None` (NATS was unreachable at start) refuses every request.
pub struct JetStreamKv {
    js: Option<jetstream::Context>,
    store: Mutex<Option<kv::Store>>,
}

impl JetStreamKv {
    pub fn new(js: Option<jetstream::Context>) -> Self {
        Self {
            js,
            store: Mutex::new(None),
        }
    }

    async fn store(&self) -> Result<kv::Store, KvUnavailable> {
        let mut slot = self.store.lock().await;
        if let Some(store) = slot.as_ref() {
            return Ok(store.clone());
        }
        let js = self
            .js
            .as_ref()
            .ok_or_else(|| KvUnavailable("nats_not_connected".into()))?;
        // Open first: settings an operator changed on an existing bucket stay as they are.
        let store = match js.get_key_value(QUOTA_BUCKET).await {
            Ok(store) => store,
            Err(_) => js
                .create_key_value(kv::Config {
                    bucket: QUOTA_BUCKET.into(),
                    description: "Aura Gateway tenant quota (ARCHITECTURE 2.2)".into(),
                    history: 1,
                    max_age: QUOTA_ENTRY_MAX_AGE,
                    storage: jetstream::stream::StorageType::File,
                    num_replicas: 1,
                    ..Default::default()
                })
                .await
                .map_err(|e| KvUnavailable(format!("bucket:{e}")))?,
        };
        *slot = Some(store.clone());
        Ok(store)
    }

    /// Reopen next time: the bucket may have been deleted or NATS may have lost its data.
    async fn forget(&self, what: String) -> KvUnavailable {
        *self.store.lock().await = None;
        KvUnavailable(what)
    }

    async fn get(&self, key: &str) -> Result<Option<KvEntry>, KvUnavailable> {
        let entry = match self.store().await?.entry(key).await {
            Ok(entry) => entry,
            Err(e) => return Err(self.forget(format!("get:{e}")).await),
        };
        let Some(entry) = entry else { return Ok(None) };
        let value = match entry.operation {
            kv::Operation::Put => serde_json::from_slice(&entry.value)
                .map_err(|e| KvUnavailable(format!("decode {key}:{e}")))?,
            // Deleted by an operator: start over, but the marker still owns the revision.
            _ => QuotaState::default(),
        };
        Ok(Some(KvEntry {
            value,
            revision: entry.revision,
        }))
    }

    async fn cas(&self, key: &str, expected: u64, value: QuotaState) -> Result<bool, KvUnavailable> {
        let bytes = serde_json::to_vec(&value).map_err(|e| KvUnavailable(format!("encode:{e}")))?;
        match self.store().await?.update(key, bytes.into(), expected).await {
            Ok(_) => Ok(true),
            Err(e) if e.kind() == kv::UpdateErrorKind::WrongLastRevision => Ok(false),
            Err(e) => Err(self.forget(format!("put:{e}")).await),
        }
    }
}

#[derive(Clone)]
pub enum QuotaKv {
    Memory(Arc<MemoryKv>),
    JetStream(Arc<JetStreamKv>),
}

impl From<Arc<MemoryKv>> for QuotaKv {
    fn from(kv: Arc<MemoryKv>) -> Self {
        Self::Memory(kv)
    }
}

impl From<JetStreamKv> for QuotaKv {
    fn from(kv: JetStreamKv) -> Self {
        Self::JetStream(Arc::new(kv))
    }
}

impl QuotaKv {
    pub(crate) async fn get(&self, key: &str) -> Result<Option<KvEntry>, KvUnavailable> {
        match self {
            Self::Memory(kv) => Ok(kv.get(key).await),
            Self::JetStream(kv) => kv.get(key).await,
        }
    }

    /// `Ok(false)` = somebody else wrote first; read again. `expected` 0 = the key must not exist.
    pub(crate) async fn cas(
        &self,
        key: &str,
        expected: u64,
        value: QuotaState,
    ) -> Result<bool, KvUnavailable> {
        match self {
            Self::Memory(kv) => Ok(kv.cas(key, expected, value).await),
            Self::JetStream(kv) => kv.cas(key, expected, value).await,
        }
    }
}
