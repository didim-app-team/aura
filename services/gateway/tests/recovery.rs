//! NATS that starts late, goes away or loses a run, on a real nats-server. Run by
//! deploy/scripts/smoke-gateway-recovery.sh (needs a `nats-server` binary).

use std::sync::Arc;
use std::time::{Duration, Instant};

use aura_gateway::{
    InflightReleaseOnce, Limits, MemoryKv, Principal, RunHubs, RunRegistry, RunTimes, TenantRateLimiter,
};
use serde_json::{json, Value};

mod common;
use common::{until, Gateway, Nats, PASSWORD, PROMPT, TOKEN};

async fn send(client: &async_nats::Client, run_id: &str, frames: &[Value]) {
    for f in frames {
        client.publish(format!("aura.stream.{run_id}"), f.to_string().into()).await.unwrap();
    }
    client.flush().await.unwrap();
}

fn answer(text: &str) -> [Value; 3] {
    [
        json!({"type": "RUN_STARTED", "seq": 1}),
        json!({"type": "TEXT_MESSAGE_CONTENT", "seq": 2, "delta": text}),
        json!({"type": "RUN_FINISHED", "seq": 3}),
    ]
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn the_gateway_waits_for_nats_and_recovers_without_a_restart() {
    let mut nats = Nats::stopped();
    let mut gateway = Gateway::start(&nats, &[]).await;
    let status = async |g: &Gateway, path: &str| g.get(path).await.unwrap().0;
    assert_eq!((status(&gateway, "/healthz").await, status(&gateway, "/readyz").await), (200, 503));
    let asked = Instant::now();
    let (st, body) = gateway.invoke("tenant-a").await;
    assert_eq!((st, &body["error"]), (503, &json!("nats_unavailable")));
    assert!(body["retry_after_ms"].is_u64() && asked.elapsed() < Duration::from_secs(2));

    nats.up().await;
    let client = nats.platform().await;
    until("ready", async || status(&gateway, "/readyz").await == 200).await;

    let (st, before) = gateway.invoke("tenant-a").await;
    assert_eq!(st, 202, "{before}");
    let run = before["run_id"].as_str().unwrap();
    send(&client, run, &answer("one")[..2]).await;
    nats.down();
    until("not ready", async || status(&gateway, "/readyz").await == 503).await;
    assert_eq!(status(&gateway, "/healthz").await, 200);
    nats.up().await;
    nats.resolver().await;
    until("ready again", async || status(&gateway, "/readyz").await == 200).await;

    // The run from before the outage goes on, new ones work, and the done event still frees a slot.
    until("the old run", async || {
        send(&client, run, &answer("two")[2..]).await;
        gateway.get(&format!("/v1/runs/{run}/events?after_seq=2")).await.is_ok_and(|(_, t)| t.contains("RUN_FINISHED"))
    })
    .await;
    let (st, after) = gateway.invoke("tenant-b").await;
    assert_eq!(st, 202, "{after}");
    let done = json!({"tenant_id": "tenant-b", "run_id": after["run_id"]});
    client.publish("aura.events.agent.invoke.done", done.to_string().into()).await.unwrap();
    until("slot freed", async || gateway.quota("tenant-b").await["inflight"] == 0).await;
    assert!(gateway.process.0.try_wait().unwrap().is_none());

    let log = gateway.stdout();
    assert!(log.contains("listening") && log.contains("disconnected"), "{log}");
    for secret in [PASSWORD, TOKEN, PROMPT] {
        assert!(!log.contains(secret), "{log}");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn finished_runs_can_be_read_for_a_while_and_are_then_gone() {
    let nats = Nats::start().await;
    let client = nats.platform().await;
    let gateway = Gateway::start(&nats, &[("AURA_RUN_KEEP_SECS", "3")]).await;
    until("ready", async || gateway.get("/readyz").await.unwrap().0 == 200).await;
    gateway.quota("tenant-a").await;
    let idle = nats.subscriptions().await;

    let mut runs = Vec::new();
    for i in 0..60 {
        let tenant = if i == 0 { "tenant-a".into() } else { format!("tenant-{}", i % 6) };
        let (st, body) = gateway.invoke(&tenant).await;
        assert_eq!(st, 202, "{body}");
        runs.push(body["run_id"].as_str().unwrap().to_string());
    }
    assert!(nats.subscriptions().await >= idle + 60);
    for run in &runs {
        send(&client, run, &answer("text")).await;
    }
    until("subscriptions closed", async || nats.subscriptions().await <= idle + 1).await;

    let events = format!("/v1/runs/{}/events", runs[0]);
    let (st, all) = gateway.get(&events).await.unwrap();
    assert!(st == 200 && all.contains("RUN_STARTED") && all.contains("RUN_FINISHED"), "{all}");
    let (_, rest) = gateway.get(&format!("{events}?after_seq=2")).await.unwrap();
    assert!(!rest.contains("TEXT_MESSAGE_CONTENT") && rest.contains("RUN_FINISHED"), "{rest}");

    // A WebSocket on a finished run gets its frames too, and the server ends it.
    let ws = async || {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let host = gateway.base.strip_prefix("http://").unwrap();
        let mut tcp = tokio::net::TcpStream::connect(host).await.unwrap();
        let ask = format!(
            "GET /v1/runs/{}/ws HTTP/1.1\r\nHost: {host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
             Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
             x-aura-tenant-id: tenant-a\r\nx-aura-principal-id: user-1\r\n\r\n",
            runs[0]
        );
        tcp.write_all(ask.as_bytes()).await.unwrap();
        let mut got = Vec::new();
        let until_end = async {
            let mut buf = [0; 4096];
            while let Ok(n @ 1..) = tcp.read(&mut buf).await {
                got.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&got);
                if text.contains("RUN_FINISHED") || text.contains("run_not_found") {
                    break;
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(2), until_end).await.expect("the WebSocket stays silent");
        String::from_utf8_lossy(&got).to_string()
    };
    let text = ws().await;
    assert!(text.starts_with("HTTP/1.1 101") && text.contains("RUN_STARTED"), "{text}");

    until("removed", async || gateway.get(&events).await.unwrap().0 == 404).await;
    assert_eq!(gateway.get(&events).await.unwrap().1, r#"{"error":"run_not_found"}"#);
    assert!(ws().await.starts_with("HTTP/1.1 404"));
    let cancel = gateway.http.post(format!("{}/v1/runs/{}/control", gateway.base, runs[0]));
    let cancel = gateway.as_user(cancel, "tenant-a").json(&json!({"type": "cancel"})).send().await.unwrap();
    assert_eq!(cancel.status().as_u16(), 404);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn a_run_that_was_never_published_leaves_nothing_behind() {
    let nats = Nats::start().await;
    nats.resolver().await; // no task stream: the publish is refused
    let gateway = Gateway::start(&nats, &[]).await;
    until("ready", async || gateway.get("/readyz").await.unwrap().0 == 200).await;
    gateway.quota("tenant-a").await;
    let idle = nats.subscriptions().await;
    for _ in 0..10 {
        assert_eq!(gateway.invoke("tenant-a").await.0, 500);
    }
    until("subscriptions closed", async || nats.subscriptions().await <= idle + 1).await;
    assert_eq!(gateway.quota("tenant-a").await["inflight"], 0);
}

/// Counts of the maps themselves, which a client cannot see.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn finished_and_lost_runs_leave_the_maps() {
    let nats = Nats::start().await;
    let client = async_nats::connect(nats.url("all")).await.unwrap();
    let registry = Arc::new(RunRegistry::new());
    let times = RunTimes { lost: Duration::from_secs(2), keep: Duration::from_secs(2) };
    let hubs = RunHubs::new(registry.clone(), times);
    let limiter = TenantRateLimiter::new(
        Arc::new(MemoryKv::new()),
        Limits { burst: 1000.0, max_inflight: 1000, ..Limits::default() },
        Arc::new(|| 1_700_000_000_000),
    );
    let user = Principal { id: "u".into(), tenant_id: "t".into() };
    let ids: Vec<_> = (0..200).map(|i| format!("r{i}")).collect();
    for id in &ids {
        limiter.try_acquire("t", id).await.unwrap();
        registry.register(id, &user).unwrap();
        hubs.start(&client, id, InflightReleaseOnce::new(limiter.clone(), "t", id.as_str())).await.unwrap();
    }
    assert_eq!((hubs.len(), registry.len()), (200, 200));

    let lost = hubs.get("r199").unwrap();
    send(&client, "r199", &answer("half")[..2]).await;
    for id in &ids[..199] {
        send(&client, id, &answer("text")).await;
    }
    until("finished runs removed", async || hubs.len() <= 1 && registry.len() <= 1).await;

    // Somebody still attached to the lost run is told, and its slot is free.
    until("lost run ends", async || lost.is_done()).await;
    let last: Value = serde_json::from_str(lost.frames().await.last().unwrap()).unwrap();
    assert_eq!((&last["type"], &last["code"], &last["seq"]), (&json!("RUN_ERROR"), &json!("run_lost"), &json!(3)));
    until("all removed", async || (hubs.len(), registry.len()) == (0, 0)).await;
    assert_eq!(limiter.peek("t").await.unwrap().inflight, 0);
    assert_eq!(hubs.get("r1").map(|_| ()), None);
}

/// Tests run in parallel, and another one may hold the port for a moment.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn the_test_server_is_up_when_it_says_so() {
    let mut nats = Nats::stopped();
    let other = std::net::TcpListener::bind(("127.0.0.1", nats.port)).unwrap();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        drop(other);
    });
    nats.up().await;
    async_nats::connect(nats.url("all")).await.unwrap();
}
