//! Tenant Fair Queue — Token Bucket + max_inflight (ARCHITECTURE §2.2).

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};

use crate::quota_kv::{KvUnavailable, QuotaKv};

pub const DEFAULT_RATE_PER_SEC: f64 = 10.0;
pub const DEFAULT_BURST: f64 = 30.0;
pub const DEFAULT_MAX_INFLIGHT: u32 = 20;
const MAX_CAS_ATTEMPTS: u64 = 32;
/// A slot whose release never arrived (Gateway down when the run ended) frees itself after this.
/// A run ends within 170 s, 320 s if its bridge dies, 700 s with a bridge that still retries;
/// the rest is slack for queueing
/// (deploy/docs/gateway-inflight-release.md).
pub const RUN_EXPIRY_MS: u64 = 900_000;
/// One quota decision, CAS retries included. Past this the caller is told to retry.
const KV_TIMEOUT: Duration = Duration::from_secs(3);
const UNAVAILABLE_RETRY_MS: u64 = 1000;
/// A failed release is retried in the background; after that `RUN_EXPIRY_MS` takes over.
const RELEASE_RETRY_SECS: [u64; 6] = [1, 2, 4, 8, 16, 32];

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

/// Stored per tenant as JSON. inflight = the runs that have not expired.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct QuotaState {
    pub tokens: f64,
    pub updated_at_ms: u64,
    /// run_id → time its slot frees itself.
    pub runs: HashMap<String, u64>,
}

/// NATS KV keys allow `[-/_=.A-Za-z0-9]`. Other tenant ids become `=` + base64url; plain ids never
/// contain `=`, so the two forms cannot collide.
pub fn quota_key(tenant_id: &str) -> Result<String, String> {
    if tenant_id.trim().is_empty() {
        return Err("tenant_id_required".into());
    }
    let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'-' || b == b'_';
    if tenant_id.bytes().all(plain) {
        Ok(format!("quota.{tenant_id}"))
    } else {
        Ok(format!("quota.={}", URL_SAFE_NO_PAD.encode(tenant_id)))
    }
}

/// State as of `now_ms`: tokens refilled, expired runs dropped.
fn current(stored: Option<QuotaState>, now_ms: u64, limits: &Limits) -> QuotaState {
    // A zero `updated_at_ms` (new or deleted entry) refills to burst.
    let mut state = stored.unwrap_or_default();
    let elapsed = now_ms.saturating_sub(state.updated_at_ms) as f64;
    state.tokens = (state.tokens + limits.rate_per_sec * elapsed / 1000.0).min(limits.burst);
    // Never backwards: a replica with a slower clock must not let the next one refill twice.
    state.updated_at_ms = state.updated_at_ms.max(now_ms);
    state.runs.retain(|_, expires_at_ms| *expires_at_ms > now_ms);
    state
}

#[derive(Debug, Clone)]
pub struct AcquireErr {
    pub error: String,
    pub status: u16,
    pub retry_after_ms: u64,
}

impl AcquireErr {
    fn new(error: impl Into<String>, status: u16, retry_after_ms: u64) -> Self {
        Self {
            error: error.into(),
            status,
            retry_after_ms,
        }
    }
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

#[derive(Clone)]
pub struct TenantRateLimiter {
    kv: QuotaKv,
    limits: Limits,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
}

impl TenantRateLimiter {
    pub fn new(
        kv: impl Into<QuotaKv>,
        limits: Limits,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self {
            kv: kv.into(),
            limits,
            now_ms,
        }
    }

    pub async fn try_acquire(&self, tenant_id: &str, run_id: &str) -> Result<(), AcquireErr> {
        if run_id.is_empty() {
            return Err(AcquireErr::new("run_id_required", 400, 1));
        }
        let key = quota_key(tenant_id).map_err(|e| AcquireErr::new(e, 400, 1))?;
        let wrote = AtomicBool::new(false);
        match within_timeout(self.acquire_loop(&key, run_id, &wrote)).await {
            Ok(decision) => decision,
            Err(KvUnavailable(why)) => {
                eprintln!("aura-gateway: quota store unavailable, request refused: {why}");
                if wrote.load(Ordering::SeqCst) {
                    // The write may have landed although its answer did not: give the slot back.
                    self.release_in_background(key, run_id);
                }
                Err(AcquireErr::new("quota_unavailable", 503, UNAVAILABLE_RETRY_MS))
            }
        }
    }

    async fn acquire_loop(
        &self,
        key: &str,
        run_id: &str,
        wrote: &AtomicBool,
    ) -> Result<Result<(), AcquireErr>, KvUnavailable> {
        for attempt in 0..MAX_CAS_ATTEMPTS {
            back_off(attempt).await;
            let now = (self.now_ms)();
            let (mut state, revision, _) = self.read(key, now).await?;
            if state.runs.contains_key(run_id) {
                return Ok(Ok(()));
            }
            if state.tokens < 1.0 {
                let wait = ((1.0 - state.tokens) / self.limits.rate_per_sec * 1000.0).ceil();
                return Ok(Err(AcquireErr::new("rate_limited", 429, wait.max(1.0) as u64)));
            }
            if state.runs.len() >= self.limits.max_inflight as usize {
                return Ok(Err(AcquireErr::new("max_inflight_exceeded", 429, 1000)));
            }
            state.tokens -= 1.0;
            state.runs.insert(run_id.to_string(), now + RUN_EXPIRY_MS);
            wrote.store(true, Ordering::SeqCst);
            if self.kv.cas(key, revision, state).await? {
                return Ok(Ok(()));
            }
            wrote.store(false, Ordering::SeqCst);
        }
        Ok(Err(AcquireErr::new("quota_cas_contention", 503, 50)))
    }

    /// (state as of now, revision for the CAS, whether an entry exists)
    async fn read(&self, key: &str, now: u64) -> Result<(QuotaState, u64, bool), KvUnavailable> {
        let raw = self.kv.get(key).await?;
        let present = raw.is_some();
        let (stored, revision) = raw.map(|e| (e.value, e.revision)).unzip();
        Ok((current(stored, now, &self.limits), revision.unwrap_or(0), present))
    }

    /// Snapshot for Admin UI / `aura.rpc.gateway.quota` get (refills tokens for display).
    pub async fn peek(&self, tenant_id: &str) -> Result<QuotaPeek, String> {
        let key = quota_key(tenant_id)?;
        let (state, _, present) = within_timeout(self.read(&key, (self.now_ms)()))
            .await
            .map_err(unavailable)?;
        let inflight = state.runs.len() as u32;
        Ok(QuotaPeek {
            tenant_id: tenant_id.to_string(),
            present,
            tokens: state.tokens,
            inflight,
            run_count: inflight,
            updated_at_ms: state.updated_at_ms,
            limits: self.limits.clone(),
        })
    }

    /// Clears usage/inflight/runs; restores tokens to burst. Does not change plan limits.
    pub async fn reset_counters(&self, tenant_id: &str) -> Result<bool, String> {
        let key = quota_key(tenant_id)?;
        let attempts = async {
            for attempt in 0..MAX_CAS_ATTEMPTS {
                back_off(attempt).await;
                let (state, revision, _) = self.read(&key, (self.now_ms)()).await?;
                let next = QuotaState {
                    tokens: self.limits.burst,
                    updated_at_ms: state.updated_at_ms,
                    runs: HashMap::new(),
                };
                if self.kv.cas(&key, revision, next).await? {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        match within_timeout(attempts).await.map_err(unavailable)? {
            true => Ok(true),
            false => Err("quota_cas_contention".into()),
        }
    }

    /// Returns (ok, released). `ok: false` = not freed yet; it is retried in the background.
    pub async fn release(&self, tenant_id: &str, run_id: &str) -> (bool, bool) {
        let Ok(key) = quota_key(tenant_id) else {
            return (true, false);
        };
        if run_id.is_empty() {
            return (true, false);
        }
        match self.release_now(&key, run_id).await {
            Ok(released) => (true, released),
            Err(why) => {
                eprintln!("aura-gateway: release of run {run_id} failed, retrying: {why}");
                self.release_in_background(key, run_id);
                (false, false)
            }
        }
    }

    async fn release_now(&self, key: &str, run_id: &str) -> Result<bool, String> {
        let attempts = async {
            for attempt in 0..MAX_CAS_ATTEMPTS {
                back_off(attempt).await;
                let (mut state, revision, _) = self.read(key, (self.now_ms)()).await?;
                if state.runs.remove(run_id).is_none() {
                    return Ok(false);
                }
                if self.kv.cas(key, revision, state).await? {
                    return Ok(true);
                }
            }
            Err(KvUnavailable("quota_cas_contention".into()))
        };
        within_timeout(attempts).await.map_err(|e| e.0)
    }

    fn release_in_background(&self, key: String, run_id: &str) {
        let (limiter, run_id) = (self.clone(), run_id.to_string());
        tokio::spawn(async move {
            for secs in RELEASE_RETRY_SECS {
                tokio::time::sleep(Duration::from_secs(secs)).await;
                if limiter.release_now(&key, &run_id).await.is_ok() {
                    return;
                }
            }
            eprintln!(
                "aura-gateway: gave up releasing run {run_id}; its slot expires {}s after it started",
                RUN_EXPIRY_MS / 1000
            );
        });
    }
}

async fn within_timeout<T>(
    work: impl Future<Output = Result<T, KvUnavailable>>,
) -> Result<T, KvUnavailable> {
    tokio::time::timeout(KV_TIMEOUT, work)
        .await
        .unwrap_or_else(|_| Err(KvUnavailable("timeout".into())))
}

fn unavailable(KvUnavailable(why): KvUnavailable) -> String {
    eprintln!("aura-gateway: quota store unavailable: {why}");
    "quota_unavailable".into()
}

/// Spread out writers that lost a CAS race so they do not collide again in step.
async fn back_off(attempt: u64) {
    if attempt > 0 {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| u64::from(d.subsec_nanos()));
        tokio::time::sleep(Duration::from_micros(nanos / 1000 % (attempt.min(10) * 2000))).await;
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
    released: AtomicBool,
}

impl InflightReleaseOnce {
    pub fn new(limiter: TenantRateLimiter, tenant_id: impl Into<String>, run_id: impl Into<String>) -> Arc<Self> {
        Arc::new(Self {
            limiter,
            tenant_id: tenant_id.into(),
            run_id: run_id.into(),
            released: AtomicBool::new(false),
        })
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn tenant_id(&self) -> &str {
        &self.tenant_id
    }

    pub fn is_released(&self) -> bool {
        self.released.load(Ordering::SeqCst)
    }

    /// Idempotent: only the first caller actually releases.
    pub async fn release_once(&self) -> bool {
        if self
            .released
            .compare_exchange(
                false,
                true,
                Ordering::SeqCst,
                Ordering::SeqCst,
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
    use crate::quota_kv::{JetStreamKv, MemoryKv, QUOTA_ENTRY_MAX_AGE};
    use std::sync::atomic::AtomicU64;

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

    fn clocked(limits: Limits) -> (TenantRateLimiter, Arc<AtomicU64>) {
        let clock = Arc::new(AtomicU64::new(1_700_000_000_000));
        let now = Arc::clone(&clock);
        let kv = Arc::new(MemoryKv::new());
        (
            TenantRateLimiter::new(kv, limits, Arc::new(move || now.load(Ordering::SeqCst))),
            clock,
        )
    }

    #[tokio::test]
    async fn a_slot_nobody_released_frees_itself_after_the_longest_run() {
        let (lim, clock) = clocked(Limits { max_inflight: 1, ..Limits::default() });
        lim.try_acquire("t", "lost").await.unwrap();

        // Every retry used and one bridge crash (700 s): the run still owns its slot.
        clock.fetch_add(700_000, Ordering::SeqCst);
        assert_eq!(lim.try_acquire("t", "next").await.unwrap_err().error, "max_inflight_exceeded");
        assert_eq!(lim.peek("t").await.unwrap().inflight, 1);

        clock.fetch_add(RUN_EXPIRY_MS - 700_000, Ordering::SeqCst);
        assert_eq!(lim.peek("t").await.unwrap().inflight, 0);
        lim.try_acquire("t", "next").await.unwrap();

        // The late completion of the expired run must not free somebody else's slot.
        assert_eq!(lim.release("t", "lost").await, (true, false));
        assert_eq!(lim.peek("t").await.unwrap().inflight, 1);
    }

    #[test]
    fn an_entry_outlives_the_runs_in_it() {
        assert!(QUOTA_ENTRY_MAX_AGE.as_millis() as u64 > RUN_EXPIRY_MS);
    }

    #[tokio::test]
    async fn a_slower_clock_does_not_refill_twice() {
        let (lim, clock) = clocked(Limits { rate_per_sec: 1.0, burst: 2.0, max_inflight: 9 });
        lim.try_acquire("t", "a").await.unwrap();
        clock.fetch_sub(1000, Ordering::SeqCst);
        lim.try_acquire("t", "b").await.unwrap();
        clock.fetch_add(1000, Ordering::SeqCst);
        assert_eq!(lim.try_acquire("t", "c").await.unwrap_err().error, "rate_limited");
    }

    #[test]
    fn tenant_ids_become_valid_and_distinct_keys() {
        assert_eq!(quota_key("tenant-A_1").unwrap(), "quota.tenant-A_1");
        assert!(quota_key(" ").is_err());
        let odd = ["a b", "a.b", "a*", ">", "팀", "=YSBi", "a/b"];
        let keys: std::collections::HashSet<_> = odd.iter().map(|t| quota_key(t).unwrap()).collect();
        assert_eq!(keys.len(), odd.len());
        for key in keys {
            let body = key.strip_prefix("quota.=").unwrap();
            assert!(body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'), "{key}");
        }
    }

    #[tokio::test]
    async fn without_a_store_nothing_is_let_through() {
        let lim = TenantRateLimiter::new(JetStreamKv::new(None), Limits::default(), Arc::new(|| 1));
        let err = lim.try_acquire("t", "r").await.unwrap_err();
        assert_eq!((err.error.as_str(), err.status, err.retry_after_ms), ("quota_unavailable", 503, 1000));
        assert_eq!(lim.peek("t").await.unwrap_err(), "quota_unavailable");
        assert_eq!(lim.reset_counters("t").await.unwrap_err(), "quota_unavailable");
        assert_eq!(lim.release("t", "r").await, (false, false));
    }
}
