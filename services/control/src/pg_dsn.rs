//! Pooler DSN for `aura-control-resolve` (admin-entrypoint.js parity).
//! Host must be CloudNativePG Pooler Service only (ARCHITECTURE §1 #3 · §2.1).

use std::env;

const DEFAULT_HOST: &str = "aura-pg-pooler.aura.svc.cluster.local";
const DEFAULT_PORT: u16 = 5432;
const DEFAULT_DB: &str = "aura";
const DEFAULT_USER: &str = "aura";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PoolerDsn {
    pub host: String,
    pub port: u16,
    pub database: String,
    pub user: String,
    pub password: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DsnError {
    PasswordRequired,
    HostNotPooler(String),
    BadPort(String),
}

impl std::fmt::Display for DsnError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PasswordRequired => write!(f, "AURA_DATABASE_PASSWORD required"),
            Self::HostNotPooler(h) => write!(f, "AURA_DATABASE_HOST must be aura-pg-pooler (got {h})"),
            Self::BadPort(p) => write!(f, "AURA_DATABASE_PORT invalid ({p})"),
        }
    }
}

impl std::error::Error for DsnError {}

/// True when host is the Pooler Service (not primary / Pod IP / rw endpoint).
pub fn host_is_pooler(host: &str) -> bool {
    host.contains("aura-pg-pooler")
}

fn read_password() -> Option<String> {
    env::var("AURA_DATABASE_PASSWORD")
        .ok()
        .or_else(|| env::var("PGPASSWORD").ok())
        .filter(|s| !s.is_empty())
}

/// Build DSN from env. Missing password → `Ok(None)` (lab StubPooler mode).
/// Password present with non-pooler host → `Err` (fail closed).
pub fn pooler_dsn_from_env() -> Result<Option<PoolerDsn>, DsnError> {
    let Some(password) = read_password() else {
        return Ok(None);
    };
    let host = env::var("AURA_DATABASE_HOST").unwrap_or_else(|_| DEFAULT_HOST.to_string());
    if !host_is_pooler(&host) {
        return Err(DsnError::HostNotPooler(host));
    }
    let port_raw = env::var("AURA_DATABASE_PORT").unwrap_or_else(|_| DEFAULT_PORT.to_string());
    let port: u16 = port_raw
        .parse()
        .map_err(|_| DsnError::BadPort(port_raw))?;
    let database = env::var("AURA_DATABASE_NAME").unwrap_or_else(|_| DEFAULT_DB.to_string());
    let user = env::var("AURA_DATABASE_USER").unwrap_or_else(|_| DEFAULT_USER.to_string());
    Ok(Some(PoolerDsn {
        host,
        port,
        database,
        user,
        password,
    }))
}

/// Prefer explicit live connect (password required). Used by callers that refuse stub fallback.
pub fn require_pooler_dsn_from_env() -> Result<PoolerDsn, DsnError> {
    match pooler_dsn_from_env()? {
        Some(d) => Ok(d),
        None => Err(DsnError::PasswordRequired),
    }
}

pub fn database_url(dsn: &PoolerDsn) -> String {
    // In-cluster Pooler is plaintext; sslmode=disable keeps sqlx from requiring server TLS.
    format!(
        "postgres://{}:{}@{}:{}/{}?sslmode=disable",
        urlencoding_user(&dsn.user),
        urlencoding_user(&dsn.password),
        dsn.host,
        dsn.port,
        dsn.database
    )
}

fn urlencoding_user(s: &str) -> String {
    // Minimal encode for userinfo (password may contain @:/).
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn clear_dsn_env() {
        for k in [
            "AURA_DATABASE_PASSWORD",
            "PGPASSWORD",
            "AURA_DATABASE_HOST",
            "AURA_DATABASE_PORT",
            "AURA_DATABASE_NAME",
            "AURA_DATABASE_USER",
        ] {
            env::remove_var(k);
        }
    }

    #[test]
    fn missing_password_yields_none_lab_mode() {
        let _g = ENV_LOCK.lock().unwrap();
        clear_dsn_env();
        assert_eq!(pooler_dsn_from_env().unwrap(), None);
    }

    #[test]
    fn rejects_non_pooler_host_when_password_set() {
        let _g = ENV_LOCK.lock().unwrap();
        clear_dsn_env();
        env::set_var("AURA_DATABASE_PASSWORD", "secret");
        env::set_var("AURA_DATABASE_HOST", "aura-pg-rw.aura.svc.cluster.local");
        match pooler_dsn_from_env() {
            Err(DsnError::HostNotPooler(h)) => {
                assert!(h.contains("aura-pg-rw"));
            }
            other => panic!("expected HostNotPooler, got {other:?}"),
        }
        clear_dsn_env();
    }

    #[test]
    fn accepts_pooler_host_and_builds_url() {
        let _g = ENV_LOCK.lock().unwrap();
        clear_dsn_env();
        env::set_var("AURA_DATABASE_PASSWORD", "p@ss:word");
        env::set_var(
            "AURA_DATABASE_HOST",
            "aura-pg-pooler.aura.svc.cluster.local",
        );
        env::set_var("AURA_DATABASE_PORT", "5432");
        env::set_var("AURA_DATABASE_NAME", "aura");
        env::set_var("AURA_DATABASE_USER", "aura");
        let dsn = pooler_dsn_from_env().unwrap().expect("dsn");
        assert!(host_is_pooler(&dsn.host));
        let url = database_url(&dsn);
        assert!(url.starts_with("postgres://aura:p%40ss%3Aword@aura-pg-pooler"));
        assert!(url.contains("sslmode=disable"));
        clear_dsn_env();
    }

    #[test]
    fn require_errors_without_password() {
        let _g = ENV_LOCK.lock().unwrap();
        clear_dsn_env();
        assert_eq!(
            require_pooler_dsn_from_env().unwrap_err(),
            DsnError::PasswordRequired
        );
    }
}
