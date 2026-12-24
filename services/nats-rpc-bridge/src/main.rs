//! aura-nats-rpc-bridge (Rust) — same queue-group / subjects / env as Node bridge.

use std::env;
use std::net::SocketAddr;

use aura_nats_rpc_bridge::{
    run_bridge, DEFAULT_FETCH_TIMEOUT_MS, DEFAULT_MAX_INFLIGHT, DEFAULT_METRICS_ADDR,
    DEFAULT_ROUTER_URL, QUEUE_GROUP,
};

#[tokio::main]
async fn main() {
    aura_log::init();
    let nats_url = env::var("NATS_URL").unwrap_or_else(|_| "nats://127.0.0.1:4222".into());
    let router_url =
        env::var("FISSION_ROUTER_URL").unwrap_or_else(|_| DEFAULT_ROUTER_URL.to_string());
    let queue = env::var("RPC_QUEUE").unwrap_or_else(|_| QUEUE_GROUP.to_string());
    let max_inflight = env::var("RPC_MAX_INFLIGHT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_MAX_INFLIGHT);
    let fetch_timeout_ms = env::var("RPC_FETCH_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS);
    let metrics_raw =
        env::var("METRICS_ADDR").unwrap_or_else(|_| DEFAULT_METRICS_ADDR.to_string());
    let metrics_addr: Option<SocketAddr> = match metrics_raw.parse() {
        Ok(addr) => Some(addr),
        Err(e) => {
            tracing::error!("bad METRICS_ADDR {metrics_raw}: {e}");
            std::process::exit(1);
        }
    };

    if let Err(e) = run_bridge(
        &nats_url,
        &router_url,
        &queue,
        max_inflight,
        fetch_timeout_ms,
        metrics_addr,
    )
    .await
    {
        tracing::error!("fatal: {e}");
        std::process::exit(1);
    }
}
