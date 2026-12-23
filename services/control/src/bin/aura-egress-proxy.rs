//! aura-egress-proxy — the only way out of the cluster for Function pods (deploy/docs/egress-registration.md).

use aura_control::egress_proxy::{is_public, refresh_forever, Allowlist, Mode, Proxy};
use aura_control::pg_dsn::{database_url, pooler_dsn_from_env};
use sqlx::PgPool;
use std::sync::Arc;

#[tokio::main]
async fn main() {
    let dsn = pooler_dsn_from_env()
        .expect("AURA_DATABASE_* invalid")
        .expect("AURA_DATABASE_PASSWORD required");
    // Lazy: a restart during a DB outage waits as not-ready instead of crash-looping.
    let pool = PgPool::connect_lazy(&database_url(&dsn)).expect("database url");
    let mode = Mode::parse(std::env::var("AURA_EGRESS_MODE").ok().as_deref());
    let port: u16 = std::env::var("PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(3128);

    let allow = Arc::new(Allowlist::default());
    tokio::spawn(refresh_forever(pool, allow.clone()));
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.expect("bind");
    eprintln!("aura-egress-proxy listening on {port} mode={mode:?}");
    Proxy { allow, mode, dialable: is_public }.serve(listener).await;
}
