//! aura-otlp-ingester — NATS Core `aura.otel.traces` → Phoenix schema (`phoenix`) in aura-pg.
//! Design: deploy/docs/agent-observability-phoenix.md §5 · services/otlp-ingester/DESIGN.md.

pub mod buffer;
pub mod config;
pub mod decode;
pub mod ingest;
pub mod store;
