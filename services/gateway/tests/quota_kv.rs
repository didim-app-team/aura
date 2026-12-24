//! Quota counters on a real nats-server. Run by deploy/scripts/smoke-gateway-quota-kv.sh
//! (needs a `nats-server` binary, so `cargo test` alone skips these).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_nats::jetstream;
use aura_gateway::{JetStreamKv, Limits, TenantRateLimiter, QUOTA_BUCKET, RUN_EXPIRY_MS};
use serde_json::json;

mod common;
use common::{until, Gateway, Nats};

impl Nats {
    /// A limiter with its own connection, like one more Gateway.
    async fn limiter(&self, max_inflight: u32) -> TenantRateLimiter {
        self.limiter_at(max_inflight, Arc::new(AtomicU64::new(1_700_000_000_000))).await
    }

    async fn limiter_at(&self, max_inflight: u32, clock: Arc<AtomicU64>) -> TenantRateLimiter {
        let client = async_nats::connect(self.url("gw")).await.unwrap();
        TenantRateLimiter::new(
            JetStreamKv::new(Some(jetstream::new(client))),
            Limits { max_inflight, ..Limits::default() },
            Arc::new(move || clock.load(Ordering::SeqCst)),
        )
    }
}

#[tokio::test]
#[ignore = "needs nats-server"]
async fn counts_survive_gateway_and_nats_restarts() {
    let mut nats = Nats::start().await;
    let first = nats.limiter(2).await;
    first.try_acquire("t", "r1").await.unwrap();
    first.try_acquire("팀 a.*", "r1").await.unwrap();
    drop(first);
    nats.down();
    nats.up().await;

    let second = nats.limiter(2).await;
    let peek = second.peek("t").await.unwrap();
    assert_eq!((peek.present, peek.inflight, peek.tokens), (true, 1, 29.0));
    assert_eq!(second.peek("팀 a.*").await.unwrap().inflight, 1);
    second.try_acquire("t", "r1").await.unwrap();
    second.try_acquire("t", "r2").await.unwrap();
    assert_eq!(second.try_acquire("t", "r3").await.unwrap_err().status, 429);
    assert_eq!(second.release("t", "r1").await, (true, true));
    second.try_acquire("t", "r3").await.unwrap();
    assert!(second.reset_counters("t").await.unwrap());
    assert_eq!(second.peek("t").await.unwrap().inflight, 0);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn two_gateways_racing_never_exceed_either_limit() {
    let nats = Nats::start().await;
    // (max_inflight, how many may pass, what the others hear). The clock stands still: no refill.
    for (tenant, max_inflight, admitted, refusal) in
        [("inflight", 20, 20, "max_inflight_exceeded"), ("rate", 100, 30, "rate_limited")]
    {
        let gateways = [nats.limiter(max_inflight).await, nats.limiter(max_inflight).await];
        let calls: Vec<_> = (0..80)
            .map(|i| {
                let lim = gateways[i % 2].clone();
                tokio::spawn(async move { lim.try_acquire(tenant, &format!("r{i}")).await.err() })
            })
            .collect();
        let mut errors = Vec::new();
        for call in calls {
            errors.extend(call.await.unwrap());
        }
        assert_eq!(80 - errors.len(), admitted, "{tenant}");
        assert!(errors.iter().all(|e| e.error == refusal), "{tenant}: {errors:?}");
        assert_eq!(gateways[0].peek(tenant).await.unwrap().inflight as usize, admitted);
    }
}

#[tokio::test]
#[ignore = "needs nats-server"]
async fn a_lost_run_expires_for_every_gateway() {
    let nats = Nats::start().await;
    let clock = Arc::new(AtomicU64::new(1_700_000_000_000));
    let dead = nats.limiter_at(1, clock.clone()).await;
    dead.try_acquire("t", "lost").await.unwrap();
    drop(dead);
    let lim = nats.limiter_at(1, clock.clone()).await;
    clock.fetch_add(RUN_EXPIRY_MS - 1, Ordering::SeqCst);
    assert_eq!(lim.try_acquire("t", "next").await.unwrap_err().error, "max_inflight_exceeded");
    clock.fetch_add(1, Ordering::SeqCst);
    lim.try_acquire("t", "next").await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn an_outage_refuses_requests_and_releases_catch_up() {
    let mut nats = Nats::start().await;
    let lim = nats.limiter(2).await;
    lim.try_acquire("t", "ends-during-outage").await.unwrap();
    nats.down();
    let asked = Instant::now();
    let err = lim.try_acquire("t", "refused").await.unwrap_err();
    assert_eq!((err.error.as_str(), err.status), ("quota_unavailable", 503));
    assert!(asked.elapsed() < Duration::from_secs(5), "{:?}", asked.elapsed());
    assert_eq!(lim.release("t", "ends-during-outage").await, (false, false));

    nats.up().await;
    until("release after the outage", async || {
        lim.peek("t").await.is_ok_and(|p| p.inflight == 0)
    })
    .await;
    // Same connection and limiter work again, also after somebody deletes the bucket.
    lim.try_acquire("t", "after").await.unwrap();
    let js = jetstream::new(async_nats::connect(nats.url("all")).await.unwrap());
    js.delete_key_value(QUOTA_BUCKET).await.unwrap();
    until("bucket created again", async || lim.try_acquire("t", "again").await.is_ok()).await;
}

#[tokio::test]
#[ignore = "needs nats-server"]
async fn existing_bucket_settings_and_deleted_entries_are_respected() {
    let nats = Nats::start().await;
    let js = jetstream::new(async_nats::connect(nats.url("all")).await.unwrap());
    let kv = js
        .create_key_value(jetstream::kv::Config {
            bucket: QUOTA_BUCKET.into(),
            history: 5,
            ..Default::default()
        })
        .await
        .unwrap();
    let lim = nats.limiter(1).await;
    lim.try_acquire("t", "a").await.unwrap();
    kv.delete("quota.t").await.unwrap();
    lim.try_acquire("t", "b").await.unwrap();
    assert_eq!(kv.status().await.unwrap().history(), 5);
}

/// The binary itself: two processes share one limit, and a restarted one still knows it.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn gateway_processes_share_and_keep_the_limit() {
    let mut nats = Nats::start().await;
    let client = nats.platform().await;

    let (a, b) = (Gateway::start(&nats, &[]).await, Gateway::start(&nats, &[]).await);
    let calls =
        futures_util::future::join_all((0..26).map(|i| if i % 2 == 0 { &a } else { &b }.invoke("tenant-a"))).await;
    let accepted: Vec<_> = calls.iter().filter(|(st, _)| *st == 202).collect();
    assert_eq!(accepted.len(), 20, "{calls:?}");
    assert_eq!(b.quota("tenant-a").await["inflight"], 20);

    drop(a);
    let a = Gateway::start(&nats, &[]).await;
    let (st, body) = a.invoke("tenant-a").await;
    assert_eq!((st, &body["error"]), (429, &json!("max_inflight_exceeded")));

    // Completion of a run that the killed process had accepted.
    let done = json!({"tenant_id": "tenant-a", "payload": {"run_id": accepted[0].1["run_id"]}});
    client.publish("aura.events.agent.invoke.done", done.to_string().into()).await.unwrap();
    until("slot freed", async || a.quota("tenant-a").await["inflight"] == 19).await;
    assert_eq!(a.invoke("tenant-a").await.0, 202);

    nats.down();
    let (st, body) = a.invoke("tenant-a").await;
    assert!(st >= 500 && body["retry_after_ms"].is_u64(), "{st} {body}");
}
