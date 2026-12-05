//! Tenant Fair Queue — Token Bucket + max_inflight (ARCHITECTURE §2.2).

use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Mutex;

pub const DEFAULT_RATE_PER_SEC: f64 = 10.0;
pub const DEFAULT_BURST: f64 = 30.0;
pub const DEFAULT_MAX_INFLIGHT: u32 = 20;
const MAX_CAS_ATTEMPTS: usize = 32;

#[derive(Debug, Clone)]
pub struct Limits {
    pub rate_per_sec: f64,
    pub burst: f64,
    pub max_inflight: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            rate_per_sec: DEFAULT_RATE_PER_SEC,
            burst: DEFAULT_BURST,
            max_inflight: DEFAULT_MAX_INFLIGHT,
        }
    }
}

#[derive(Debug, Clone)]
pub struct QuotaState {
    pub tokens: f64,
    pub updated_at_ms: u64,
    pub inflight: u32,
    pub runs: HashMap<String, bool>,
}

#[derive(Debug, Clone)]
struct KvEntry {
    value: QuotaState,
    revision: u64,
}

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

pub fn quota_key(tenant_id: &str) -> Result<String, String> {
    if tenant_id.trim().is_empty() {
        return Err("tenant_id_required".into());
    }
    Ok(format!("quota.{tenant_id}"))
}

fn empty_state(burst: f64, now_ms: u64) -> QuotaState {
    QuotaState {
        tokens: burst,
        updated_at_ms: now_ms,
        inflight: 0,
        runs: HashMap::new(),
    }
}

fn refill(state: &QuotaState, now_ms: u64, limits: &Limits) -> QuotaState {
    let elapsed = now_ms.saturating_sub(state.updated_at_ms) as f64;
    let added = (limits.rate_per_sec * elapsed) / 1000.0;
    QuotaState {
        tokens: (state.tokens + added).min(limits.burst),
        updated_at_ms: now_ms,
        inflight: state.inflight,
        runs: state.runs.clone(),
    }
}

fn retry_after_ms(state: &QuotaState, limits: &Limits) -> u64 {
    if state.inflight >= limits.max_inflight {
        return 1000;
    }
    if state.tokens >= 1.0 {
        return 1;
    }
    let need = 1.0 - state.tokens;
    ((need / limits.rate_per_sec) * 1000.0).ceil().max(1.0) as u64
}

#[derive(Debug, Clone)]
pub struct AcquireErr {
    pub error: String,
    pub status: u16,
    pub retry_after_ms: u64,
}

/// Admin / RPC peek snapshot (ARCHITECTURE §2.2 · admin-ui Phase 2).
#[derive(Debug, Clone)]
pub struct QuotaPeek {
    pub tenant_id: String,
    pub present: bool,
    pub tokens: f64,
    pub inflight: u32,
    pub run_count: u32,
    pub updated_at_ms: u64,
    pub limits: Limits,
}

pub struct TenantRateLimiter {
    kv: Arc<MemoryKv>,
    limits: Limits,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl Clone for TenantRateLimiter {
    fn clone(&self) -> Self {
        Self {
            kv: Arc::clone(&self.kv),
            limits: self.limits.clone(),
            now_ms: Arc::clone(&self.now_ms),
        }
    }
}

impl TenantRateLimiter {
    pub fn new(
        kv: Arc<MemoryKv>,
        limits: Limits,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self { kv, limits, now_ms }
    }

    pub async fn try_acquire(
        &self,
        tenant_id: &str,
        run_id: &str,
    ) -> Result<(), AcquireErr> {
        if run_id.is_empty() {
            return Err(AcquireErr {
                error: "run_id_required".into(),
                status: 400,
                retry_after_ms: 1,
            });
        }
        let key = quota_key(tenant_id).map_err(|e| AcquireErr {
            error: e,
            status: 400,
            retry_after_ms: 1,
        })?;
        let now = (self.now_ms)();

        for _ in 0..MAX_CAS_ATTEMPTS {
            let raw = self.kv.get(&key).await;
            let revision = raw.as_ref().map(|e| e.revision).unwrap_or(0);
            let mut state = match raw {
                Some(e) => refill(&e.value, now, &self.limits),
                None => empty_state(self.limits.burst, now),
            };

            if state.runs.contains_key(run_id) {
                return Ok(());
            }
            if state.tokens < 1.0 {
                return Err(AcquireErr {
                    error: "rate_limited".into(),
                    status: 429,
                    retry_after_ms: retry_after_ms(&state, &self.limits),
                });
            }
            if state.inflight >= self.limits.max_inflight {
                return Err(AcquireErr {
                    error: "max_inflight_exceeded".into(),
                    status: 429,
                    retry_after_ms: retry_after_ms(&state, &self.limits),
                });
            }

            state.tokens -= 1.0;
            state.inflight += 1;
            state.runs.insert(run_id.to_string(), true);
            state.updated_at_ms = now;

            if self.kv.cas(&key, revision, state).await {
                return Ok(());
            }
        }
        Err(AcquireErr {
            error: "quota_cas_contention".into(),
            status: 503,
            retry_after_ms: 50,
        })
    }

    /// Snapshot for Admin UI / `aura.rpc.gateway.quota` get (refills tokens for display).
    pub async fn peek(&self, tenant_id: &str) -> Result<QuotaPeek, String> {
        let key = quota_key(tenant_id)?;
        let now = (self.now_ms)();
        let raw = self.kv.get(&key).await;
        let present = raw.is_some();
        let state = match raw {
            Some(e) => refill(&e.value, now, &self.limits),
            None => empty_state(self.limits.burst, now),
        };
        Ok(QuotaPeek {
            tenant_id: tenant_id.to_string(),
            present,
            tokens: state.tokens,
            inflight: state.inflight,
            run_count: state.runs.len() as u32,
            updated_at_ms: state.updated_at_ms,
            limits: self.limits.clone(),
        })
    }

    /// Clears usage/inflight/runs; restores tokens to burst. Does not change plan limits.
    pub async fn reset_counters(&self, tenant_id: &str) -> Result<bool, String> {
        let key = quota_key(tenant_id)?;
        let now = (self.now_ms)();
        for _ in 0..MAX_CAS_ATTEMPTS {
            let raw = self.kv.get(&key).await;
            let revision = raw.as_ref().map(|e| e.revision).unwrap_or(0);
            let next = QuotaState {
                tokens: self.limits.burst,
                updated_at_ms: now,
                inflight: 0,
                runs: HashMap::new(),
            };
            if self.kv.cas(&key, revision, next).await {
                return Ok(true);
            }
        }
        Err("quota_cas_contention".into())
    }

    /// Returns (ok, released).
    pub async fn release(&self, tenant_id: &str, run_id: &str) -> (bool, bool) {
        if run_id.is_empty() {
            return (true, false);
        }
        let Ok(key) = quota_key(tenant_id) else {
            return (true, false);
        };
        let now = (self.now_ms)();
        for _ in 0..MAX_CAS_ATTEMPTS {
            let Some(raw) = self.kv.get(&key).await else {
                return (true, false);
            };
            let revision = raw.revision;
            let mut state = refill(&raw.value, now, &self.limits);
            if !state.runs.contains_key(run_id) {
                return (true, false);
            }
            state.runs.remove(run_id);
            state.inflight = state.inflight.saturating_sub(1);
            state.updated_at_ms = now;
            if self.kv.cas(&key, revision, state).await {
                return (true, true);
            }
        }
        (false, false)
    }
}

pub fn is_terminal_stream_frame(frame: &serde_json::Value) -> bool {
    matches!(
        frame.get("type").and_then(|v| v.as_str()),
        Some("run.completed")
            | Some("error")
            | Some("RUN_FINISHED")
            | Some("RUN_ERROR")
    )
}

pub fn is_terminal_invoke_event(subject: &str) -> bool {
    subject == "aura.events.agent.invoke.done" || subject == "aura.events.agent.invoke.error"
}

/// Raw Core stream payload (JSON string) — used by live SSE pump.
pub fn stream_payload_is_terminal(payload: &str) -> bool {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(payload) {
        return is_terminal_stream_frame(&v);
    }
    // Fall back for slightly malformed / concatenated frames.
    payload.contains("\"run.completed\"")
        || payload.contains("\"RUN_FINISHED\"")
        || payload.contains("\"RUN_ERROR\"")
        || payload.contains("\"type\":\"error\"")
}

/// One-shot inflight release shared by pump (완료), SSE Drop (취소), done/error events.
pub struct InflightReleaseOnce {
    limiter: TenantRateLimiter,
    tenant_id: String,
    run_id: String,
    released: std::sync::atomic::AtomicBool,
}

impl InflightReleaseOnce {
    pub fn new(limiter: TenantRateLimiter, tenant_id: impl Into<String>, run_id: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            limiter,
            tenant_id: tenant_id.into(),
            run_id: run_id.into(),
            released: std::sync::atomic::AtomicBool::new(false),
        })
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn is_released(&self) -> bool {
        self.released.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Idempotent: only the first caller actually releases.
    pub async fn release_once(&self) -> bool {
        if self
            .released
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_err()
        {
            return false;
        }
        let (_ok, did) = self.limiter.release(&self.tenant_id, &self.run_id).await;
        did
    }
}

/// SSE / client disconnect — Drop schedules `release_once` (취소).
pub struct SseCancelRelease {
    once: Option<Arc<InflightReleaseOnce>>,
}

impl SseCancelRelease {
    pub fn new(once: Arc<InflightReleaseOnce>) -> Self {
        Self { once: Some(once) }
    }

    /// Call after terminal frame was delivered so Drop is a no-op.
    pub fn disarm(&mut self) {
        self.once = None;
    }
}

impl Drop for SseCancelRelease {
    fn drop(&mut self) {
        if let Some(once) = self.once.take() {
            // Cancel path: free the slot even if the agent is still winding down.
            tokio::spawn(async move {
                once.release_once().await;
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn peek_defaults_when_absent_and_after_acquire() {
        let kv = Arc::new(MemoryKv::new());
        let now: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| 1_700_000_000_000u64);
        let lim = TenantRateLimiter::new(Arc::clone(&kv), Limits::default(), Arc::clone(&now));
        let absent = lim.peek("t-peek").await.unwrap();
        assert!(!absent.present);
        assert_eq!(absent.tokens, DEFAULT_BURST);
        assert_eq!(absent.inflight, 0);
        assert_eq!(absent.run_count, 0);
        assert_eq!(absent.limits.rate_per_sec, DEFAULT_RATE_PER_SEC);

        lim.try_acquire("t-peek", "r1").await.unwrap();
        let present = lim.peek("t-peek").await.unwrap();
        assert!(present.present);
        assert_eq!(present.tokens, DEFAULT_BURST - 1.0);
        assert_eq!(present.inflight, 1);
        assert_eq!(present.run_count, 1);
    }

    #[tokio::test]
    async fn reset_counters_clears_usage() {
        let kv = Arc::new(MemoryKv::new());
        let now: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| 1_700_000_000_000u64);
        let lim = TenantRateLimiter::new(
            Arc::clone(&kv),
            Limits {
                rate_per_sec: 100.0,
                burst: 50.0,
                max_inflight: 10,
            },
            Arc::clone(&now),
        );
        lim.try_acquire("t-reset", "a").await.unwrap();
        lim.try_acquire("t-reset", "b").await.unwrap();
        assert!(lim.reset_counters("t-reset").await.unwrap());
        let snap = lim.peek("t-reset").await.unwrap();
        assert!(snap.present);
        assert_eq!(snap.tokens, 50.0);
        assert_eq!(snap.inflight, 0);
        assert_eq!(snap.run_count, 0);
        lim.try_acquire("t-reset", "c").await.unwrap();
    }

    #[tokio::test]
    async fn acquire_and_release_idempotent() {
        let kv = Arc::new(MemoryKv::new());
        let now = Arc::new(|| 1_700_000_000_000u64);
        let lim = TenantRateLimiter::new(kv, Limits::default(), now);
        lim.try_acquire("t1", "r1").await.unwrap();
        lim.try_acquire("t1", "r1").await.unwrap();
        let (ok, released) = lim.release("t1", "r1").await;
        assert!(ok && released);
        let (ok2, released2) = lim.release("t1", "r1").await;
        assert!(ok2 && !released2);
    }

    #[tokio::test]
    async fn max_inflight_429() {
        let kv = Arc::new(MemoryKv::new());
        let now = Arc::new(|| 1_700_000_000_000u64);
        let lim = TenantRateLimiter::new(
            kv,
            Limits {
                rate_per_sec: 100.0,
                burst: 100.0,
                max_inflight: 2,
            },
            now,
        );
        lim.try_acquire("t", "a").await.unwrap();
        lim.try_acquire("t", "b").await.unwrap();
        let err = lim.try_acquire("t", "c").await.unwrap_err();
        assert_eq!(err.status, 429);
        assert_eq!(err.error, "max_inflight_exceeded");
    }

    #[tokio::test]
    async fn release_once_on_complete_frees_inflight() {
        let kv = Arc::new(MemoryKv::new());
        let now: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| 1_700_000_000_000u64);
        let lim = TenantRateLimiter::new(
            Arc::clone(&kv),
            Limits {
                rate_per_sec: 100.0,
                burst: 100.0,
                max_inflight: 1,
            },
            Arc::clone(&now),
        );
        lim.try_acquire("t", "r1").await.unwrap();
        let once = InflightReleaseOnce::new(lim.clone(), "t", "r1");
        assert!(stream_payload_is_terminal(r#"{"type":"run.completed"}"#));
        assert!(once.release_once().await);
        assert!(!once.release_once().await);
        // Slot free again.
        lim.try_acquire("t", "r2").await.unwrap();
    }

    #[tokio::test]
    async fn cancel_drop_releases_inflight() {
        let kv = Arc::new(MemoryKv::new());
        let now: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| 1_700_000_000_000u64);
        let lim = TenantRateLimiter::new(
            Arc::clone(&kv),
            Limits {
                rate_per_sec: 100.0,
                burst: 100.0,
                max_inflight: 1,
            },
            Arc::clone(&now),
        );
        lim.try_acquire("t", "cancel-1").await.unwrap();
        let once = InflightReleaseOnce::new(lim.clone(), "t", "cancel-1");
        {
            let _guard = SseCancelRelease::new(Arc::clone(&once));
            // Drop = client cancel
        }
        // Allow spawned Drop task to run.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert!(once.is_released());
        lim.try_acquire("t", "cancel-2").await.unwrap();
    }
}
