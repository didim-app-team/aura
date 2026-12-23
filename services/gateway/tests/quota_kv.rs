//! Quota counters on a real nats-server. Run by deploy/scripts/smoke-gateway-quota-kv.sh
//! (needs a `nats-server` binary, so `cargo test` alone skips these).

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_nats::jetstream;
use aura_gateway::{JetStreamKv, Limits, TenantRateLimiter, QUOTA_BUCKET, RUN_EXPIRY_MS};
use futures_util::StreamExt;
use serde_json::{json, Value};

/// What the Gateway needs once NATS accounts exist (deploy/docs/gateway-fair-queue.md).
const PERMISSIONS: &str = r#"
  publish: ["$JS.API.STREAM.INFO.KV_aura_quota", "$JS.API.STREAM.CREATE.KV_aura_quota",
            "$JS.API.DIRECT.GET.KV_aura_quota.>", "$KV.aura_quota.>"]
  subscribe: ["_INBOX.>"]
"#;

struct Killed(Child);

impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

struct Nats {
    dir: PathBuf,
    port: u16,
    server: Option<Killed>,
}

impl Nats {
    async fn start() -> Self {
        let port = free_port();
        let dir = std::env::temp_dir().join(format!("aura-quota-kv-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conf = format!(
            "listen: \"127.0.0.1:{port}\"\njetstream {{ store_dir: {:?} }}\nno_auth_user: all\n\
             authorization {{ users: [ {{user: all, password: x}}, {{user: gw, password: x, permissions: {{ {PERMISSIONS} }} }} ] }}\n",
            dir.join("js")
        );
        std::fs::write(dir.join("nats.conf"), conf).unwrap();
        let mut nats = Self { dir, port, server: None };
        nats.up().await;
        nats
    }

    async fn up(&mut self) {
        let bin = std::env::var("NATS_SERVER_BIN").unwrap_or_else(|_| "nats-server".into());
        let log = std::fs::File::create(self.dir.join("nats.log")).unwrap();
        let child = Command::new(bin)
            .arg("-c")
            .arg(self.dir.join("nats.conf"))
            .stderr(log)
            .stdout(Stdio::null())
            .spawn()
            .expect("nats-server (NATS_SERVER_BIN)");
        self.server = Some(Killed(child));
        for _ in 0..100 {
            if tokio::net::TcpStream::connect(("127.0.0.1", self.port)).await.is_ok() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("nats-server: {}", std::fs::read_to_string(self.dir.join("nats.log")).unwrap());
    }

    fn down(&mut self) {
        self.server = None;
    }

    fn url(&self, user: &str) -> String {
        format!("nats://{user}:x@127.0.0.1:{}", self.port)
    }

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

impl Drop for Nats {
    fn drop(&mut self) {
        self.down();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn until(what: &str, mut ready: impl AsyncFnMut() -> bool) {
    let start = Instant::now();
    while !ready().await {
        assert!(start.elapsed() < Duration::from_secs(20), "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(100)).await;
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
    let client = async_nats::connect(nats.url("all")).await.unwrap();
    let js = jetstream::new(client.clone());
    js.create_stream(jetstream::stream::Config {
        name: "AURA_TASKS".into(),
        subjects: vec!["aura.tasks.>".into()],
        ..Default::default()
    })
    .await
    .unwrap();
    let mut resolves = client.subscribe("aura.rpc.control.resolve").await.unwrap();
    let responder = client.clone();
    tokio::spawn(async move {
        while let Some(m) = resolves.next().await {
            let done = json!({"type": "control.resolve.done", "runtime": "nodejs"}).to_string();
            responder.publish(m.reply.unwrap(), done.into()).await.unwrap();
        }
    });

    let http = reqwest::Client::new();
    let url = nats.url("all");
    let gateway = async || {
        let port = free_port();
        let child = Command::new(env!("CARGO_BIN_EXE_aura-gateway"))
            .env("NATS_URL", &url)
            .env("PORT", port.to_string())
            .env("AURA_AUTHN_BYPASS", "1")
            .spawn()
            .unwrap();
        let base = format!("http://127.0.0.1:{port}");
        until("gateway", async || http.get(format!("{base}/healthz")).send().await.is_ok()).await;
        (Killed(child), base)
    };
    let invoke = async |base: &str| -> (u16, Value) {
        let r = http
            .post(format!("{base}/v1/agent/invoke"))
            .header("x-aura-tenant-id", "tenant-a")
            .header("x-aura-principal-id", "user-1")
            .json(&json!({"agent": "demo", "version": "1", "input": {"text": "hi"}}))
            .send()
            .await
            .unwrap();
        (r.status().as_u16(), r.json().await.unwrap())
    };
    let quota = async |base: &str| -> Value {
        let ask = json!({"op": "get", "tenant_id": "tenant-a"});
        http.post(format!("{base}/rpc")).json(&ask).send().await.unwrap().json().await.unwrap()
    };

    let ((a, base_a), (_b, base_b)) = (gateway().await, gateway().await);
    let calls = futures_util::future::join_all(
        (0..26).map(|i| invoke(if i % 2 == 0 { &base_a } else { &base_b })),
    )
    .await;
    let accepted: Vec<_> = calls.iter().filter(|(st, _)| *st == 202).collect();
    assert_eq!(accepted.len(), 20, "{calls:?}");
    assert_eq!(quota(&base_b).await["inflight"], 20);

    drop(a);
    let (_a, base_a) = gateway().await;
    let (st, body) = invoke(&base_a).await;
    assert_eq!((st, &body["error"]), (429, &json!("max_inflight_exceeded")));

    // Completion of a run that the killed process had accepted.
    let done = json!({"tenant_id": "tenant-a", "payload": {"run_id": accepted[0].1["run_id"]}});
    client.publish("aura.events.agent.invoke.done", done.to_string().into()).await.unwrap();
    until("slot freed", async || quota(&base_a).await["inflight"] == 19).await;
    assert_eq!(invoke(&base_a).await.0, 202);

    nats.down();
    let (st, body) = invoke(&base_a).await;
    assert!(st >= 500 && body["retry_after_ms"].is_u64(), "{st} {body}");
}
