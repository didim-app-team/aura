//! Service logs on stdout. Without `init` every `tracing` line of a service is lost.
//!
//! Never log tokens, prompts, tool arguments or answers, nor an error text that may quote them.

use tracing_subscriber::filter::{LevelFilter, Targets};
use tracing_subscriber::prelude::*;

/// `RUST_LOG` replaces this. Libraries stay at `warn`: their lower levels print requests and headers.
/// `async_nats=info` is the state of the connection.
fn default_levels() -> Targets {
    Targets::new()
        .with_default(LevelFilter::WARN)
        .with_target("aura", LevelFilter::INFO)
        .with_target("async_nats", LevelFilter::INFO)
}

fn levels(rust_log: Option<&str>) -> Targets {
    rust_log.filter(|s| !s.trim().is_empty()).and_then(|s| s.parse().ok()).unwrap_or_else(default_levels)
}

/// Call once, first thing in `main`.
pub fn init() {
    let format = tracing_subscriber::fmt::layer().with_ansi(false);
    let levels = levels(std::env::var("RUST_LOG").ok().as_deref());
    tracing_subscriber::registry().with(format.with_filter(levels)).init();
}

#[cfg(test)]
mod tests {
    use super::*;
    use tracing::Level;

    #[test]
    fn services_log_info_and_libraries_only_problems() {
        for unset in [None, Some(""), Some("not a = level")] {
            let l = levels(unset);
            assert!(l.would_enable("aura_gateway::rate_limit", &Level::INFO));
            assert!(l.would_enable("hyper", &Level::WARN));
            assert!(!l.would_enable("hyper", &Level::INFO));
            assert!(!l.would_enable("aura_gateway", &Level::DEBUG));
        }
        assert!(levels(Some("aura=debug")).would_enable("aura_auth", &Level::DEBUG));
    }
}
