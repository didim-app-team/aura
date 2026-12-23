//! The bridge against a real nats-server and a stand-in Fission router.
//! `NATS_SERVER_BIN=/path/to/nats-server cargo test -p aura-nats-task-bridge --test live_nats`
//! Without NATS_SERVER_BIN these tests do nothing.

use std::collections::HashMap;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_nats::jetstream::{self, consumer::PullConsumer, stream};
use aura_nats_task_bridge::{run_task_bridge, TaskBridgeConfig};
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

const AGENT: &str = "aura.tasks.agent.invoke";

struct Lab {
    server: Child,
    dir: std::path::PathBuf,
    url: String,
    router: String,
    client: async_nats::Client,
    js: jetstream::Context,
    calls: Arc<Mutex<HashMap<String, usize>>>,
}

impl Drop for Lab {
    fn drop(&mut self) {
        let _ = self.server.kill();
        let _ = self.server.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// What the router does is the task's `mode`; `calls` counts requests per run_id.
async fn router(calls: Arc<Mutex<HashMap<String, usize>>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = listener.accept().await.unwrap();
            let calls = calls.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let task: Value = loop {
                    let mut chunk = [0u8; 4096];
                    let n = sock.read(&mut chunk).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf);
                    if let Some(v) = text.split_once("\r\n\r\n").and_then(|(_, b)| serde_json::from_str(b).ok()) {
                        break v;
                    }
                };
                let n = {
                    let mut c = calls.lock().unwrap();
                    let n = c.entry(task["run_id"].as_str().unwrap().to_string()).or_default();
                    *n += 1;
                    *n
                };
                let full = ("429 Too Many Requests", "X-Fission-Component: executor\r\n", r#"{"component":"executor","reason":"capacity_exceeded"}"#);
                let ok = ("200 OK", "", r#"{"type":"agent.invoke.done","ok":true}"#);
                let (status, header, body) = match task["mode"].as_str().unwrap() {
                    "hang" => return tokio::time::sleep(Duration::from_secs(60)).await,
                    "cut" => {
                        let _ = sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 500\r\n\r\n{\"typ").await;
                        return;
                    }
                    "full_twice" if n <= 2 => full,
                    "full" => full,
                    "slow" => {
                        tokio::time::sleep(Duration::from_millis(1500)).await;
                        ok
                    }
                    _ => ok,
                };
                let len = body.len();
                let _ = sock
                    .write_all(format!("HTTP/1.1 {status}\r\n{header}content-length: {len}\r\nconnection: close\r\n\r\n{body}").as_bytes())
                    .await;
            });
        }
    });
    url
}

impl Lab {
    async fn start(name: &str) -> Option<Lab> {
        let Ok(bin) = std::env::var("NATS_SERVER_BIN") else {
            eprintln!("skipped: NATS_SERVER_BIN is not set");
            return None;
        };
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let dir = std::env::temp_dir().join(format!("aura-task-bridge-{}-{name}", std::process::id()));
        let server = Command::new(bin)
            .args(["-js", "-a", "127.0.0.1", "-p", &port.to_string(), "-sd"])
            .arg(&dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let url = format!("nats://127.0.0.1:{port}");
        let client = loop {
            match async_nats::connect(&url).await {
                Ok(c) => break c,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        };
        let js = jetstream::new(client.clone());
        // As in deploy/scripts/ensure-streams.sh.
        for (name, subject, retention) in [
            ("AURA_TASKS", "aura.tasks.>", stream::RetentionPolicy::WorkQueue),
            ("AURA_EVENTS", "aura.events.>", stream::RetentionPolicy::Limits),
            ("AURA_DLQ", "aura.dlq.>", stream::RetentionPolicy::Limits),
        ] {
            let c = stream::Config { name: name.into(), subjects: vec![subject.into()], retention, ..Default::default() };
            js.create_stream(c).await.unwrap();
        }
        let calls = Arc::default();
        let router = router(Arc::clone(&calls)).await;
        Some(Lab { server, dir, url, router, client, js, calls })
    }

    fn bridge(&self) -> (oneshot::Sender<()>, JoinHandle<Result<(), String>>) {
        let cfg = TaskBridgeConfig {
            nats_url: self.url.clone(),
            router_url: self.router.clone(),
            stream: "AURA_TASKS".into(),
            max_inflight: 8,
            fetch_timeout_ms: 2_500,
            start_window_ms: 4_000,
            ack_wait_ms: 1_000,
            max_deliver: 5,
            working_interval_ms: 200,
        };
        let (stop, stopped) = oneshot::channel::<()>();
        let run = run_task_bridge(cfg, async move {
            let _ = stopped.await;
        });
        (stop, tokio::spawn(run))
    }

    async fn task(&self, run_id: &str, mode: &str) {
        let t = json!({"run_id": run_id, "mode": mode, "session_id": "s1", "principal": {"id": "alice", "tenant_id": "t1"}});
        self.js.publish(AGENT, t.to_string().into()).await.unwrap().await.unwrap();
    }

    fn calls(&self, run_id: &str) -> usize {
        self.calls.lock().unwrap().get(run_id).copied().unwrap_or(0)
    }

    /// Every message in the stream.
    async fn all(&self, name: &str) -> Vec<(String, Value)> {
        let stream = self.js.get_stream(name).await.unwrap();
        let state = stream.get_info().await.unwrap().state;
        let mut out = vec![];
        for seq in state.first_sequence..=state.last_sequence {
            if let Ok(m) = stream.get_raw_message(seq).await {
                out.push((m.subject.to_string(), serde_json::from_slice(&m.payload).unwrap()));
            }
        }
        out
    }

    async fn wait_empty(&self, secs: u64) {
        for _ in 0..secs * 10 {
            if self.all("AURA_TASKS").await.is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("tasks left: {:?}", self.all("AURA_TASKS").await);
    }
}

fn of<'a>(all: &'a [(String, Value)], run_id: &str) -> Vec<&'a (String, Value)> {
    all.iter().filter(|(_, v)| v["id"] == run_id || v.pointer("/payload/run_id") == Some(&json!(run_id))).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_once_retries_what_never_started_and_keeps_the_rest() {
    let Some(lab) = Lab::start("main").await else { return };
    let mut chat = lab.client.subscribe("aura.stream.hang").await.unwrap();
    let mut control = lab.client.subscribe("aura.control.hang").await.unwrap();
    lab.client.flush().await.unwrap();
    let (stop, run) = lab.bridge();
    for (id, mode) in [("ok", "ok"), ("hang", "hang"), ("cut", "cut"), ("full2", "full_twice"), ("full", "full"), ("slow", "slow")] {
        lab.task(id, mode).await;
    }
    lab.wait_empty(15).await;
    // Longer than AckWait: nothing comes back.
    tokio::time::sleep(Duration::from_millis(1500)).await;

    let (events, dlq) = (lab.all("AURA_EVENTS").await, lab.all("AURA_DLQ").await);
    // (run, calls, event, dead letter's may_have_run)
    for (id, calls, event, letter) in [
        ("ok", 1, "done", None),
        ("slow", 1, "done", None),
        ("full2", 3, "done", None),
        ("hang", 1, "error", Some(true)),
        ("cut", 1, "error", Some(true)),
        ("full", 3, "error", Some(false)),
    ] {
        assert_eq!(lab.calls(id), calls, "{id}");
        let e = of(&events, id);
        assert_eq!(e.len(), 1, "{id}: {e:?}");
        assert_eq!(e[0].0, format!("aura.events.agent.invoke.{event}"), "{id}");
        let d = of(&dlq, id);
        assert_eq!(d.len(), usize::from(letter.is_some()), "{id}: {d:?}");
        if let Some(may_have_run) = letter {
            assert_eq!(d[0].0, "aura.dlq.tasks.agent.invoke");
            assert_eq!(d[0].1["may_have_run"], may_have_run, "{id}");
            assert_eq!(d[0].1["src"], AGENT);
        }
    }
    let frame: Value = serde_json::from_slice(&chat.next().await.unwrap().payload).unwrap();
    assert_eq!((&frame["type"], &frame["code"]), (&json!("RUN_ERROR"), &json!("task_outcome_unknown")));
    assert_eq!(control.next().await.unwrap().payload, r#"{"type":"cancel"}"#);
    let _ = stop.send(());
    run.await.unwrap().unwrap();
}

/// The bridge is killed while a Function runs. The next bridge must not run the task again.
#[tokio::test(flavor = "multi_thread")]
async fn a_task_from_a_killed_bridge_is_not_run_again() {
    let Some(lab) = Lab::start("killed").await else { return };
    // A bridge that took the task and died, as JetStream sees it.
    let (stop, run) = lab.bridge();
    let _ = stop.send(());
    run.await.unwrap().unwrap();
    lab.task("lost", "ok").await;
    let consumer: PullConsumer = lab.js.get_stream("AURA_TASKS").await.unwrap().get_consumer("aura_task_bridge_agent").await.unwrap();
    let mut taken = consumer.fetch().max_messages(1).messages().await.unwrap();
    assert!(taken.next().await.is_some());

    let (stop, run) = lab.bridge();
    lab.wait_empty(10).await;
    assert_eq!(lab.calls("lost"), 0);
    let dlq = lab.all("AURA_DLQ").await;
    assert_eq!((dlq.len(), &dlq[0].1["may_have_run"], &dlq[0].1["tries"]), (1, &json!(true), &json!(2)));
    let _ = stop.send(());
    run.await.unwrap().unwrap();
}

/// SIGTERM: what has started is finished, nothing new is taken.
#[tokio::test(flavor = "multi_thread")]
async fn stopping_finishes_started_tasks() {
    let Some(lab) = Lab::start("stop").await else { return };
    let (stop, run) = lab.bridge();
    lab.task("slow", "slow").await;
    while lab.calls("slow") == 0 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let _ = stop.send(());
    run.await.unwrap().unwrap();
    assert!(lab.all("AURA_TASKS").await.is_empty());
    assert_eq!(lab.all("AURA_EVENTS").await[0].0, "aura.events.agent.invoke.done");
    assert!(lab.all("AURA_DLQ").await.is_empty());
}

/// No DLQ stream: the task must stay, and must not run a second time when it is delivered again.
#[tokio::test(flavor = "multi_thread")]
async fn a_task_is_not_dropped_until_the_dlq_has_it() {
    let Some(lab) = Lab::start("nodlq").await else { return };
    lab.js.delete_stream("AURA_DLQ").await.unwrap();
    let (stop, run) = lab.bridge();
    lab.task("cut", "cut").await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(lab.all("AURA_TASKS").await.len(), 1);
    let c = stream::Config { name: "AURA_DLQ".into(), subjects: vec!["aura.dlq.>".into()], ..Default::default() };
    lab.js.create_stream(c).await.unwrap();
    lab.wait_empty(20).await;
    assert_eq!(lab.calls("cut"), 1);
    assert_eq!(lab.all("AURA_DLQ").await.len(), 1);
    let _ = stop.send(());
    run.await.unwrap().unwrap();
}
