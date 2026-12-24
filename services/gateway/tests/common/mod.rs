//! A throwaway nats-server and the Gateway binary on it.
#![allow(dead_code)] // each test file uses a part

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::{Duration, Instant};

use async_nats::jetstream;
use futures_util::StreamExt;
use serde_json::{json, Value};

pub const PASSWORD: &str = "password-of-this-test";
pub const TOKEN: &str = "token-of-this-test";
pub const PROMPT: &str = "prompt of this test";

/// What the Gateway needs once NATS accounts exist (deploy/docs/gateway-fair-queue.md).
const PERMISSIONS: &str = r#"
  publish: ["$JS.API.STREAM.INFO.KV_aura_quota", "$JS.API.STREAM.CREATE.KV_aura_quota",
            "$JS.API.DIRECT.GET.KV_aura_quota.>", "$KV.aura_quota.>"]
  subscribe: ["_INBOX.>"]
"#;

pub struct Killed(pub Child);

impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// Not one the system hands out (32768 and up): other tests and every open connection use those. Each test
/// process starts at its own place.
pub fn free_port() -> u16 {
    static NEXT: AtomicU16 = AtomicU16::new(0);
    loop {
        let port = 10_000 + (std::process::id() % 200) as u16 * 100 + NEXT.fetch_add(1, Ordering::SeqCst);
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

pub struct Nats {
    dir: PathBuf,
    pub port: u16,
    monitor: u16,
    server: Option<Killed>,
}

impl Nats {
    pub async fn start() -> Self {
        let mut nats = Self::stopped();
        nats.up().await;
        nats
    }

    /// Configured, but not running yet.
    pub fn stopped() -> Self {
        let (port, monitor) = (free_port(), free_port());
        let dir = std::env::temp_dir().join(format!("aura-quota-kv-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let conf = format!(
            "listen: \"127.0.0.1:{port}\"\nhttp: \"127.0.0.1:{monitor}\"\njetstream {{ store_dir: {:?} }}\nno_auth_user: all\n\
             authorization {{ users: [ {{user: all, password: {PASSWORD}}}, {{user: gw, password: {PASSWORD}, permissions: {{ {PERMISSIONS} }} }} ] }}\n",
            dir.join("js")
        );
        std::fs::write(dir.join("nats.conf"), conf).unwrap();
        Self { dir, port, monitor, server: None }
    }

    /// Returns when this very server is ready, JetStream included. A server that found its port taken is
    /// started again.
    pub async fn up(&mut self) {
        let bin = std::env::var("NATS_SERVER_BIN").unwrap_or_else(|_| "nats-server".into());
        let health = format!("http://127.0.0.1:{}/healthz", self.monitor);
        for _ in 0..200 {
            let running = self.server.as_mut().is_some_and(|s| s.0.try_wait().unwrap().is_none());
            if !running {
                let log = std::fs::File::create(self.dir.join("nats.log")).unwrap();
                let child = Command::new(&bin)
                    .arg("-c")
                    .arg(self.dir.join("nats.conf"))
                    .stderr(log)
                    .stdout(Stdio::null())
                    .spawn()
                    .expect("nats-server (NATS_SERVER_BIN)");
                self.server = Some(Killed(child));
            } else if reqwest::get(&health).await.is_ok_and(|r| r.status().is_success()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("nats-server: {}", std::fs::read_to_string(self.dir.join("nats.log")).unwrap());
    }

    pub fn down(&mut self) {
        self.server = None;
    }

    pub fn url(&self, user: &str) -> String {
        format!("nats://{user}:{PASSWORD}@127.0.0.1:{}", self.port)
    }

    /// Subscriptions the server holds, all clients together.
    pub async fn subscriptions(&self) -> u64 {
        let url = format!("http://127.0.0.1:{}/varz", self.monitor);
        reqwest::get(url).await.unwrap().json::<Value>().await.unwrap()["subscriptions"].as_u64().unwrap()
    }

    /// The task stream and a responder for `control.resolve`: what an invoke needs from the platform.
    pub async fn platform(&self) -> async_nats::Client {
        let client = async_nats::connect(self.url("all")).await.unwrap();
        jetstream::new(client.clone())
            .create_stream(jetstream::stream::Config {
                name: "AURA_TASKS".into(),
                subjects: vec!["aura.tasks.>".into()],
                ..Default::default()
            })
            .await
            .unwrap();
        self.resolver().await;
        client
    }

    pub async fn resolver(&self) {
        let client = async_nats::connect(self.url("all")).await.unwrap();
        let mut resolves = client.subscribe("aura.rpc.control.resolve").await.unwrap();
        let asker = client.clone();
        tokio::spawn(async move {
            while let Some(m) = resolves.next().await {
                let done = json!({"type": "control.resolve.done", "runtime": "nodejs"}).to_string();
                client.publish(m.reply.unwrap(), done.into()).await.unwrap();
            }
        });
        // The server may still be reading the subscription when `subscribe` returns.
        until("resolver", async || asker.request("aura.rpc.control.resolve", "".into()).await.is_ok()).await;
    }
}

impl Drop for Nats {
    fn drop(&mut self) {
        self.down();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

pub async fn until(what: &str, mut ready: impl AsyncFnMut() -> bool) {
    let start = Instant::now();
    while !ready().await {
        assert!(start.elapsed() < Duration::from_secs(20), "timed out: {what}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// The real binary with its own port and log file.
pub struct Gateway {
    pub process: Killed,
    pub base: String,
    pub http: reqwest::Client,
    log: PathBuf,
}

impl Gateway {
    pub async fn start(nats: &Nats, env: &[(&str, &str)]) -> Self {
        let port = free_port();
        let log = nats.dir.join(format!("gateway-{port}.log"));
        let child = Command::new(env!("CARGO_BIN_EXE_aura-gateway"))
            .env("NATS_URL", nats.url("all"))
            .env("PORT", port.to_string())
            .env("AURA_AUTHN_BYPASS", "1")
            .env_remove("RUST_LOG")
            .envs(env.iter().copied())
            .stdout(std::fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        let gateway = Self {
            process: Killed(child),
            base: format!("http://127.0.0.1:{port}"),
            http: reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap(),
            log,
        };
        until("gateway", async || gateway.get("/healthz").await.is_ok()).await;
        gateway
    }

    /// Started and connected to NATS.
    pub async fn ready(nats: &Nats) -> Self {
        let gateway = Self::start(nats, &[]).await;
        until("ready", async || gateway.get("/readyz").await.is_ok_and(|r| r.0 == 200)).await;
        gateway
    }

    /// Status and body; an error when nothing answers within 10 s.
    pub async fn get(&self, path: &str) -> reqwest::Result<(u16, String)> {
        let r = self.as_user(self.http.get(format!("{}{path}", self.base)), "tenant-a").send().await?;
        Ok((r.status().as_u16(), r.text().await?))
    }

    pub fn as_user(&self, r: reqwest::RequestBuilder, tenant: &str) -> reqwest::RequestBuilder {
        r.header("x-aura-tenant-id", tenant).header("x-aura-principal-id", "user-1")
    }

    pub async fn invoke(&self, tenant: &str) -> (u16, Value) {
        let r = self
            .as_user(self.http.post(format!("{}/v1/agent/invoke", self.base)), tenant)
            .bearer_auth(TOKEN)
            .json(&json!({"agent": "demo", "version": "1", "input": {"text": PROMPT}}))
            .send()
            .await
            .unwrap();
        (r.status().as_u16(), r.json().await.unwrap())
    }

    pub async fn quota(&self, tenant: &str) -> Value {
        let ask = json!({"op": "get", "tenant_id": tenant});
        self.http.post(format!("{}/rpc", self.base)).json(&ask).send().await.unwrap().json().await.unwrap()
    }

    pub fn stdout(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap()
    }
}
