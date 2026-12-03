//! Object Store env for archive / object_gc (Garage/`aura-content`).
//! Incomplete env → `None` (lab stub handlers; no invent appliance).

use std::env;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct S3Env {
    pub endpoint: String,
    pub region: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

fn non_empty(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}

/// Read `AURA_S3_*` + `ACCESS_KEY_ID` / `ACCESS_SECRET_KEY`. All required or `None`.
pub fn s3_env_from_env() -> Option<S3Env> {
    Some(S3Env {
        endpoint: non_empty("AURA_S3_ENDPOINT")?,
        region: non_empty("AURA_S3_REGION").unwrap_or_else(|| "us-east-1".to_string()),
        access_key_id: non_empty("ACCESS_KEY_ID")?,
        secret_access_key: non_empty("ACCESS_SECRET_KEY")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    fn clear_s3_env() {
        for k in [
            "AURA_S3_ENDPOINT",
            "AURA_S3_REGION",
            "ACCESS_KEY_ID",
            "ACCESS_SECRET_KEY",
        ] {
            env::remove_var(k);
        }
    }

    #[test]
    fn incomplete_env_is_none() {
        let _g = ENV_LOCK.lock().unwrap();
        clear_s3_env();
        assert_eq!(s3_env_from_env(), None);
        env::set_var("AURA_S3_ENDPOINT", "http://rustfs.aura.svc.cluster.local:9000");
        assert_eq!(s3_env_from_env(), None);
        clear_s3_env();
    }

    #[test]
    fn complete_env_yields_s3() {
        let _g = ENV_LOCK.lock().unwrap();
        clear_s3_env();
        env::set_var("AURA_S3_ENDPOINT", "http://rustfs.aura.svc.cluster.local:9000");
        env::set_var("AURA_S3_REGION", "us-east-1");
        env::set_var("ACCESS_KEY_ID", "ak");
        env::set_var("ACCESS_SECRET_KEY", "sk");
        let s3 = s3_env_from_env().expect("s3");
        assert!(s3.endpoint.contains("rustfs"));
        assert_eq!(s3.region, "us-east-1");
        assert_eq!(s3.access_key_id, "ak");
        clear_s3_env();
    }
}
