//! The binary writes failed calls to stdout, without the payload. Run by
//! deploy/scripts/smoke-gateway-recovery.sh (needs a `nats-server` binary).

use std::net::TcpListener;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::Duration;

struct Killed(Child);

impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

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

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs nats-server"]
async fn a_failed_call_is_logged_without_its_payload() {
    let port = free_port();
    let url = format!("nats://127.0.0.1:{port}");
    let bin = std::env::var("NATS_SERVER_BIN").unwrap_or_else(|_| "nats-server".into());
    let _nats = Killed(
        Command::new(bin).args(["-a", "127.0.0.1", "-p", &port.to_string()]).stderr(Stdio::null()).spawn().unwrap(),
    );
    let client = loop {
        if let Ok(c) = async_nats::connect(&url).await {
            break c;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let mut bridge = Killed(
        Command::new(env!("CARGO_BIN_EXE_aura-nats-rpc-bridge"))
            .env("NATS_URL", &url)
            .env("FISSION_ROUTER_URL", format!("http://127.0.0.1:{}", free_port()))
            .env("METRICS_ADDR", "127.0.0.1:0")
            .env_remove("RUST_LOG")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap(),
    );
    let payload = r#"{"runtime":"nodejs","arguments":{"q":"argument-of-this-test"}}"#;
    let mut answer = None;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        if let Ok(m) = client.request("aura.rpc.mcp.tool", payload.into()).await {
            answer = Some(String::from_utf8_lossy(&m.payload).to_string());
            break;
        }
    }
    assert!(answer.unwrap().contains("fission_invoke_failed"));
    bridge.0.kill().unwrap();
    let mut log = String::new();
    std::io::Read::read_to_string(&mut bridge.0.stdout.take().unwrap(), &mut log).unwrap();
    assert!(log.contains("listen") && log.contains("ERROR") && log.contains("call failed"), "{log}");
    assert!(!log.contains("argument-of-this-test"), "{log}");
    println!("{log}");
}
