//! Environment → settings. Pure (takes a lookup) so tests need no process env.

use crate::buffer::Config;
use crate::store::valid_schema;
use std::time::Duration;

pub const DEFAULT_SUBJECT: &str = "aura.otel.traces";
pub const DEFAULT_QUEUE: &str = "aura-otlp-ingester";
const DEFAULT_DB_HOST: &str = "aura-pg-pooler.aura.svc.cluster.local";

#[derive(Debug, Clone, PartialEq)]
pub struct Settings {
    pub nats_url: String,
    pub subject: String,
    pub queue: String,
    pub schema: String,
    pub channel_capacity: usize,
    pub buffer: Config,
    pub database_url: String,
    pub pool_size: u32,
    pub schema_check_interval: Duration,
    pub retention_interval: Duration,
    pub stats_interval: Duration,
}

fn num<T: std::str::FromStr>(get: &impl Fn(&str) -> Option<String>, key: &str, default: T) -> Result<T, String> {
    match get(key).filter(|v| !v.is_empty()) {
        None => Ok(default),
        Some(v) => v.parse().map_err(|_| format!("{key} invalid ({v})")),
    }
}

fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Same `AURA_DATABASE_*` contract as other services: host must be the Pooler Service.
pub fn database_url(get: &impl Fn(&str) -> Option<String>) -> Result<String, String> {
    let password = get("AURA_DATABASE_PASSWORD")
        .or_else(|| get("PGPASSWORD"))
        .filter(|s| !s.is_empty())
        .ok_or("AURA_DATABASE_PASSWORD required")?;
    let host = get("AURA_DATABASE_HOST").unwrap_or_else(|| DEFAULT_DB_HOST.into());
    if !host.contains("aura-pg-pooler") {
        return Err(format!("AURA_DATABASE_HOST must be aura-pg-pooler (got {host})"));
    }
    let port: u16 = num(get, "AURA_DATABASE_PORT", 5432)?;
    let db = get("AURA_DATABASE_NAME").unwrap_or_else(|| "aura".into());
    let user = get("AURA_DATABASE_USER").unwrap_or_else(|| "aura".into());
    Ok(format!("postgres://{}:{}@{host}:{port}/{db}?sslmode=disable", enc(&user), enc(&password)))
}

pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Result<Settings, String> {
    let schema = get("AURA_OTLP_SCHEMA").unwrap_or_else(|| "phoenix".into());
    if !valid_schema(&schema) {
        return Err(format!("AURA_OTLP_SCHEMA invalid ({schema})"));
    }
    let d = Config::default();
    let buffer = Config {
        flush_spans: num(&get, "AURA_OTLP_FLUSH_SPANS", d.flush_spans)?.max(1),
        flush_interval: Duration::from_millis(num(&get, "AURA_OTLP_FLUSH_MS", 1000u64)?.max(10)),
        write_retries: num(&get, "AURA_OTLP_WRITE_RETRIES", d.write_retries)?,
        retry_backoff: d.retry_backoff,
    };
    Ok(Settings {
        nats_url: get("NATS_URL").unwrap_or_else(|| "nats://127.0.0.1:4222".into()),
        subject: get("AURA_OTLP_SUBJECT").unwrap_or_else(|| DEFAULT_SUBJECT.into()),
        queue: get("AURA_OTLP_QUEUE").unwrap_or_else(|| DEFAULT_QUEUE.into()),
        schema,
        channel_capacity: num(&get, "AURA_OTLP_CHANNEL_CAPACITY", 256usize)?.max(1),
        buffer,
        database_url: database_url(&get)?,
        pool_size: num(&get, "AURA_OTLP_PG_POOL", 4u32)?.max(2),
        schema_check_interval: Duration::from_secs(num(&get, "AURA_OTLP_SCHEMA_CHECK_SECS", 60u64)?.max(1)),
        retention_interval: Duration::from_secs(num(&get, "AURA_OTLP_RETENTION_SECS", 3600u64)?.max(60)),
        stats_interval: Duration::from_secs(num(&get, "AURA_OTLP_STATS_SECS", 60u64)?.max(1)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn defaults_with_password_only() {
        let s = from_lookup(env(&[("AURA_DATABASE_PASSWORD", "p@ss:w")])).unwrap();
        assert_eq!(s.subject, "aura.otel.traces");
        assert_eq!(s.queue, "aura-otlp-ingester");
        assert_eq!(s.schema, "phoenix");
        assert_eq!(s.channel_capacity, 256);
        assert_eq!(s.buffer.flush_spans, 1000);
        assert_eq!(s.retention_interval, Duration::from_secs(3600));
        assert_eq!(
            s.database_url,
            "postgres://aura:p%40ss%3Aw@aura-pg-pooler.aura.svc.cluster.local:5432/aura?sslmode=disable"
        );
    }

    #[test]
    fn password_is_required_and_host_must_be_pooler() {
        assert!(from_lookup(env(&[])).unwrap_err().contains("PASSWORD"));
        let e = from_lookup(env(&[("PGPASSWORD", "x"), ("AURA_DATABASE_HOST", "aura-pg-rw")])).unwrap_err();
        assert!(e.contains("aura-pg-pooler"), "{e}");
    }

    #[test]
    fn overrides_and_validation() {
        let s = from_lookup(env(&[
            ("PGPASSWORD", "x"),
            ("AURA_OTLP_SCHEMA", "phx2"),
            ("AURA_OTLP_FLUSH_SPANS", "50"),
            ("AURA_OTLP_CHANNEL_CAPACITY", "8"),
        ]))
        .unwrap();
        assert_eq!((s.schema.as_str(), s.buffer.flush_spans, s.channel_capacity), ("phx2", 50, 8));
        assert!(from_lookup(env(&[("PGPASSWORD", "x"), ("AURA_OTLP_SCHEMA", "a;b")])).is_err());
        assert!(from_lookup(env(&[("PGPASSWORD", "x"), ("AURA_OTLP_FLUSH_SPANS", "many")])).is_err());
    }
}
