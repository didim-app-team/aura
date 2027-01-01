//! The real binary in front of a fake provider: the largest message Chat allows, more than that, many at
//! once, and what is logged.

use std::net::TcpListener;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::{extract::State, http::StatusCode, routing::post, Json, Router};
use serde_json::{json, Value};

/// chat-ui `attachments.ts`: 10 files of 5 MiB. As base64 one is 4/3 of that.
const FILES: usize = 10;
const IMAGE: usize = (5 * 1024 * 1024usize).div_ceil(3) * 4;
const PROMPT: &str = "prompt of this test";

/// Not one the system hands out (32768 and up): other tests and every open connection use those. Each test
/// process starts at its own place.
fn free_port() -> u16 {
    static NEXT: AtomicU16 = AtomicU16::new(0);
    loop {
        let port = 10_000 + (std::process::id() % 200) as u16 * 100 + NEXT.fetch_add(1, Ordering::SeqCst);
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

struct Gateway {
    child: Child,
    dir: std::path::PathBuf,
    url: String,
    /// Bytes of image data that the provider got, all requests together.
    provider_got: Arc<AtomicUsize>,
}

impl Drop for Gateway {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl Gateway {
    async fn start() -> Self {
        let provider_got = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/v1/chat/completions", post(provider))
            .layer(axum::extract::DefaultBodyLimit::disable())
            .with_state(provider_got.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let port = free_port();
        let dir = std::env::temp_dir().join(format!("aura-llm-gateway-test-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let providers = json!({"providers": [{"name": "fake", "kind": "openai", "baseUrl": base, "model": "m"}]});
        std::fs::write(dir.join("providers.json"), providers.to_string()).unwrap();
        let child = Command::new(env!("CARGO_BIN_EXE_aura-llm-gateway"))
            .env("AURA_LLM_PROVIDERS_FILE", dir.join("providers.json"))
            .env("PORT", port.to_string())
            .env("MALLOC_MMAP_THRESHOLD_", "1048576") // as in the manifest
            .env_remove("NATS_URL")
            .env_remove("RUST_LOG")
            .stdout(std::fs::File::create(dir.join("log")).unwrap())
            .spawn()
            .unwrap();
        let gateway = Self { child, dir, url: format!("http://127.0.0.1:{port}"), provider_got };
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if reqwest::get(format!("{}/healthz", gateway.url)).await.is_ok() {
                return gateway;
            }
        }
        panic!("aura-llm-gateway did not start");
    }

    async fn chat(&self, text: &str, images: usize, stream: bool) -> (u16, Value) {
        let mut png = vec![
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R',
            0, 0, 0, 8, 0, 0, 0, 8, 8, 6, 0, 0, 0,
        ];
        png.resize(((IMAGE / 4) * 3).min(5 * 1024 * 1024), 0);
        let url = format!(
            "data:image/png;base64,{}",
            base64_encode(&png)
        );
        let mut content = vec![json!({"type": "text", "text": text})];
        content.extend((0..images).map(|_| json!({"type": "image_url", "image_url": {"url": url}})));
        let body = json!({"model": "m", "stream": stream, "messages": [{"role": "user", "content": content}]});
        let r = reqwest::Client::new()
            .post(format!("{}/v1/chat/completions", self.url))
            .header("x-aura-tenant-id", "t")
            .json(&body)
            .send()
            .await
            .expect("an answer, not a broken connection");
        let (status, text) = (r.status().as_u16(), r.text().await.unwrap());
        // A streamed answer ends with the whole of it.
        let whole = text.trim_end().strip_suffix("data: [DONE]").and_then(|t| t.trim_end().rsplit("data: ").next());
        (status, serde_json::from_str(whole.unwrap_or(&text)).expect("a JSON answer"))
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.dir.join("log")).unwrap()
    }

    /// The most memory the process ever had, in MiB. Linux `/proc`; other hosts skip.
    fn peak_mib(&self) -> Option<usize> {
        let status = std::fs::read_to_string(format!("/proc/{}/status", self.child.id())).ok()?;
        let line = status.lines().find(|l| l.starts_with("VmHWM"))?;
        Some(line.split_whitespace().nth(1)?.parse::<usize>().ok()? / 1024)
    }
}

fn base64_encode(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

async fn provider(State(got): State<Arc<AtomicUsize>>, Json(body): Json<Value>) -> (StatusCode, Json<Value>) {
    let content = &body["messages"][0]["content"];
    if content[0]["text"].as_str().unwrap().contains("refuse") {
        // Providers quote the request in their errors.
        return (StatusCode::BAD_REQUEST, Json(json!({"error": content[0]["text"]})));
    }
    let images = content.as_array().unwrap().iter().filter_map(|p| p["image_url"]["url"].as_str());
    got.fetch_add(images.map(|u| u.len() - "data:image/png;base64,".len()).sum(), Ordering::SeqCst);
    // Long enough for the other requests to come in.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let message = json!({"role": "assistant", "content": "ok"});
    (StatusCode::OK, Json(json!({"choices": [{"message": message, "finish_reason": "stop"}]})))
}

#[tokio::test(flavor = "multi_thread")]
async fn the_largest_chat_message_goes_through() {
    let gateway = Gateway::start().await;
    for (i, stream) in [false, true].into_iter().enumerate() {
        let (status, body) = gateway.chat(PROMPT, FILES, stream).await;
        assert_eq!(status, 200, "{body}");
        // The second is the same question: from the cache.
        assert_eq!(body["aura"]["cache"]["hit"], i == 1);
        assert_eq!(gateway.provider_got.load(Ordering::SeqCst), FILES * IMAGE);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_larger_one_gets_a_clear_error() {
    let gateway = Gateway::start().await;
    let (status, body) = gateway.chat(PROMPT, FILES + 2, true).await;
    assert_eq!((status, &body["error"]), (413, &json!("request_too_large")));
    assert!(body["max_bytes"].as_u64().unwrap() as usize > FILES * IMAGE);
    assert!(gateway.log().contains("request_too_large"));
}

#[tokio::test(flavor = "multi_thread")]
async fn many_large_ones_at_once_stay_within_the_pod_limit() {
    let gateway = Gateway::start().await;
    let texts: Vec<_> = (0..4).map(|i| format!("{PROMPT} {i}")).collect();
    let calls = texts.iter().map(|t| gateway.chat(t, FILES, t.ends_with('1')));
    let answers = futures_util::future::join_all(calls).await;
    assert!(answers.iter().filter(|a| a.0 == 200).count() >= 2);
    // A slow machine may not get to all of them in time.
    for (status, body) in answers {
        assert!(status == 200 || (status == 503 && body["error"] == "overloaded"), "{status} {body}");
    }
    let manifest = include_str!("../../../deploy/k8s/llm-gateway/deployment.yaml");
    assert!(manifest.contains("MALLOC_MMAP_THRESHOLD_\n              value: \"1048576\""));
    let limit = manifest.split("limits:").nth(1).unwrap().split("memory: ").nth(1).unwrap();
    let limit: usize = limit.split("Mi").next().unwrap().parse().unwrap();
    if let Some(peak) = gateway.peak_mib() {
        println!("peak {peak} MiB of {limit}");
        assert!(peak * 4 < limit * 3, "peak {peak} MiB, limit {limit} MiB");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn failures_are_logged_without_the_prompt() {
    let gateway = Gateway::start().await;
    let (status, _) = gateway.chat(&format!("refuse {PROMPT}"), 0, false).await;
    assert_eq!(status, 400);
    let log = gateway.log();
    assert!(log.contains("listening") && log.contains("status=400"), "{log}");
    assert!(!log.contains(PROMPT), "{log}");
}
