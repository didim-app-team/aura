//! Exact-match response cache (M5). Lab/CI SoR = process-local + TTL 300s.
//! Multi-replica L2 = Aura Valkey (`nopsy-cache` feature `valkey`). NATS KV는 응답 캐시 SoR가 아님.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Default TTL for lab/CI process-local ResponseCache (seconds).
pub const DEFAULT_CACHE_TTL_SECS: u64 = 300;

#[derive(Clone)]
struct CacheEntry {
    body: Value,
    expires_at_ms: u64,
}

/// Process-local exact-match response cache. Tenant-scoped keys; TTL eviction on read/write.
/// Optional L2 is Aura Valkey (`nopsy-cache` feature `valkey`).
pub struct ResponseCache {
    ttl_ms: u64,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    entries: Mutex<HashMap<String, CacheEntry>>,
    l2: Option<Arc<dyn nopsy_common::CacheStore>>,
    handle: Option<tokio::runtime::Handle>,
}

impl ResponseCache {
    pub fn new(ttl_secs: u64, now_ms: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self {
            ttl_ms: ttl_secs.saturating_mul(1000).max(1),
            now_ms,
            entries: Mutex::new(HashMap::new()),
            l2: None,
            handle: None,
        }
    }

    pub fn with_valkey(
        ttl_secs: u64,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
        l2: Arc<dyn nopsy_common::CacheStore>,
        handle: tokio::runtime::Handle,
    ) -> Self {
        let mut c = Self::new(ttl_secs, now_ms);
        c.l2 = Some(l2);
        c.handle = Some(handle);
        c
    }

    pub fn with_default_ttl(now_ms: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self::new(DEFAULT_CACHE_TTL_SECS, now_ms)
    }

    pub fn get(&self, key: &str) -> Option<Value> {
        let now = (self.now_ms)();
        let mut map = self.entries.lock().unwrap();
        match map.get(key) {
            Some(e) if e.expires_at_ms > now => Some(e.body.clone()),
            Some(_) => {
                map.remove(key);
                None
            }
            None => {
                drop(map);
                self.l2_get(key)
            }
        }
    }

    fn l2_get(&self, key: &str) -> Option<Value> {
        let (l2, handle) = (self.l2.as_ref()?, self.handle.as_ref()?);
        let raw = handle.block_on(l2.get(key))?;
        let body: Value = serde_json::from_slice(&raw).ok()?;
        self.put(key, body.clone());
        Some(body)
    }

    pub fn put(&self, key: &str, body: Value) {
        let now = (self.now_ms)();
        let mut map = self.entries.lock().unwrap();
        map.retain(|_, e| e.expires_at_ms > now);
        map.insert(
            key.to_string(),
            CacheEntry {
                body: body.clone(),
                expires_at_ms: now.saturating_add(self.ttl_ms),
            },
        );
        drop(map);
        if let (Some(l2), Some(handle), Ok(bytes)) =
            (&self.l2, &self.handle, serde_json::to_vec(&body))
        {
            let l2 = l2.clone();
            let key = key.to_string();
            let ttl = self.ttl_ms / 1000;
            handle.spawn(async move {
                l2.put(&key, bytes.into(), ttl.max(1)).await;
            });
        }
    }

    pub fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Build stable hash key: tenant + resolved model + messages + tools/tool_choice/max_tokens/temperature.
/// 키 계산은 `nopsy-cache` 프로파일 `aura`가 한다.
pub fn exact_match_cache_key(
    tenant_id: &str,
    model: &str,
    messages: &[Value],
    extras: &Value,
) -> String {
    // Prefer the caller's body when it already holds `messages` (no image clone).
    let assembled;
    let body = if extras
        .get("messages")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        == Some(messages)
    {
        extras
    } else {
        let mut body = extras.clone();
        if !body.is_object() {
            body = json!({});
        }
        body["messages"] = Value::Array(messages.to_vec());
        assembled = body;
        &assembled
    };
    if let Some(key) = crate::nopsy_pipe::aura_cache_key(tenant_id, model, body) {
        return key;
    }
    let settings = ["tools", "tool_choice", "max_tokens", "temperature"].map(|k| extras.get(k));
    let mut hash = Sha256::new();
    serde_json::to_writer(&mut hash, &(tenant_id, model, messages, settings))
        .expect("hashing cannot fail");
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn cache_eligible(
    tenant_id: &str,
    model: &str,
    body: &Value,
    action: nopsy_common::GuardrailAction,
) -> bool {
    crate::nopsy_pipe::aura_cache_key_for(tenant_id, model, body, action).is_some()
}

/// Marker attached under `aura.cache` on chat responses.
pub fn cache_marker(hit: bool, key: &str) -> Value {
    json!({
        "hit": hit,
        "key": key,
        "kind": "exact_match",
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[test]
    fn key_is_tenant_scoped_and_stable() {
        let msgs = vec![json!({"role":"user","content":"hi"})];
        let extras = json!({});
        let a = exact_match_cache_key("t1", "m1", &msgs, &extras);
        let b = exact_match_cache_key("t1", "m1", &msgs, &extras);
        let other_tenant = exact_match_cache_key("t2", "m1", &msgs, &extras);
        let other_model = exact_match_cache_key("t1", "m2", &msgs, &extras);
        assert_eq!(a, b);
        assert_ne!(a, other_tenant);
        assert_ne!(a, other_model);
        assert_eq!(a.len(), 64); // sha256 hex
    }

    #[test]
    fn key_includes_sampling_and_tools() {
        let msgs = vec![json!({"role":"user","content":"hi"})];
        let base = exact_match_cache_key("t", "m", &msgs, &json!({}));
        let with_temp = exact_match_cache_key("t", "m", &msgs, &json!({"temperature": 0.2}));
        let with_tools = exact_match_cache_key(
            "t",
            "m",
            &msgs,
            &json!({"tools":[{"type":"function","function":{"name":"x"}}]}),
        );
        assert_ne!(base, with_temp);
        assert_ne!(base, with_tools);
    }

    #[test]
    fn ttl_expires_entries() {
        let clock = Arc::new(AtomicU64::new(1_000_000));
        let c = clock.clone();
        let cache = ResponseCache::new(1, Arc::new(move || c.load(Ordering::SeqCst)));
        let key = "k1";
        cache.put(key, json!({"ok": true}));
        assert!(cache.get(key).is_some());
        clock.store(1_000_000 + 1001, Ordering::SeqCst);
        assert!(cache.get(key).is_none());
    }
}
