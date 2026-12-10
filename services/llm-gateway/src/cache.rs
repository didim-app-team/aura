//! Exact-match response cache (M5). Lab/CI SoR = process-local + TTL 300s.
//! Multi-replica preferred store = NATS JetStream KV (ARCHITECTURE §2.2) — Redis OK as cache only, never as queue.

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
pub struct ResponseCache {
    ttl_ms: u64,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    entries: Mutex<HashMap<String, CacheEntry>>,
}

impl ResponseCache {
    pub fn new(ttl_secs: u64, now_ms: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self {
            ttl_ms: ttl_secs.saturating_mul(1000).max(1),
            now_ms,
            entries: Mutex::new(HashMap::new()),
        }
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
            None => None,
        }
    }

    pub fn put(&self, key: &str, body: Value) {
        let now = (self.now_ms)();
        let mut map = self.entries.lock().unwrap();
        map.retain(|_, e| e.expires_at_ms > now);
        map.insert(
            key.to_string(),
            CacheEntry {
                body,
                expires_at_ms: now.saturating_add(self.ttl_ms),
            },
        );
    }

    pub fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

/// Build stable hash key: tenant + resolved model + messages + tools/tool_choice/max_tokens/temperature.
pub fn exact_match_cache_key(
    tenant_id: &str,
    model: &str,
    messages: &[Value],
    extras: &Value,
) -> String {
    let material = json!({
        "tenant_id": tenant_id,
        "model": model,
        "messages": messages,
        "tools": extras.get("tools").cloned().unwrap_or(Value::Null),
        "tool_choice": extras.get("tool_choice").cloned().unwrap_or(Value::Null),
        "max_tokens": extras.get("max_tokens").cloned().unwrap_or(Value::Null),
        "temperature": extras.get("temperature").cloned().unwrap_or(Value::Null),
    });
    let bytes = serde_json::to_vec(&material).unwrap_or_default();
    let digest = Sha256::digest(&bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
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
        let with_temp =
            exact_match_cache_key("t", "m", &msgs, &json!({"temperature": 0.2}));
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
