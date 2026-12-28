//! The erase log: one object per request in a bucket outside the cluster, apart from the backups.
//! Written before anything is erased, so that a restore can erase it again (compliance-erase.md «백업 복구 뒤 재파기»).
//! Holds no user id. The worker's account cannot delete; the bucket's lifecycle expires objects.

use aura_memory::object_gc::BUCKET;
use aura_s3::{S3Client, S3Error};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const PREFIX: &str = "erase-log/";
pub const RETENTION_DAYS: i64 = 90;
const FIELDS: [&str; 6] = ["request_id", "tenant_id", "scope", "subject_hash", "approved_at", "execute_after"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub request_id: String,
    pub tenant_id: String,
    pub scope: String,
    pub subject_hash: String,
    pub approved_at: DateTime<Utc>,
    pub execute_after: DateTime<Utc>,
}

/// Same as `createErasure` in services/control/erasures.js.
pub fn subject_hash(request_id: &str, who: &str) -> String {
    Sha256::digest(format!("{request_id}:{who}").as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => matches!(c, '0'..='9' | 'a'..='f'),
        })
}

impl Record {
    pub fn parse(v: &Value) -> Result<Self, String> {
        let bad = |f: &str| format!("erase_log_invalid:{f}");
        let obj = v.as_object().ok_or_else(|| bad("object"))?;
        if obj.len() != FIELDS.len() {
            return Err(bad("fields"));
        }
        let text = |f: &str| obj.get(f).and_then(Value::as_str).map(str::to_string).ok_or_else(|| bad(f));
        let time = |f: &str| {
            DateTime::parse_from_rfc3339(&text(f)?).map(|t| t.with_timezone(&Utc)).map_err(|_| bad(f))
        };
        let r = Self {
            request_id: text("request_id")?,
            tenant_id: text("tenant_id")?,
            scope: text("scope")?,
            subject_hash: text("subject_hash")?,
            approved_at: time("approved_at")?,
            execute_after: time("execute_after")?,
        };
        if !is_uuid(&r.request_id) {
            return Err(bad("request_id"));
        }
        if !is_uuid(&r.tenant_id) {
            return Err(bad("tenant_id"));
        }
        if r.scope != "user" && r.scope != "tenant" {
            return Err(bad("scope"));
        }
        if r.subject_hash.len() != 64 || !r.subject_hash.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')) {
            return Err(bad("subject_hash"));
        }
        // The database enforces the 24 h grace in its own time zone.
        if r.execute_after <= r.approved_at {
            return Err(bad("execute_after"));
        }
        Ok(r)
    }

    pub fn to_json(&self) -> Value {
        json!({
            "request_id": self.request_id, "tenant_id": self.tenant_id, "scope": self.scope,
            "subject_hash": self.subject_hash, "approved_at": self.approved_at.to_rfc3339(),
            "execute_after": self.execute_after.to_rfc3339(),
        })
    }

    pub fn key(&self) -> String {
        format!("{PREFIX}{}/{}.json", self.tenant_id, self.request_id)
    }
}

pub trait EraseLog {
    /// Adds the record. An identical one already there is fine; a different one is an error.
    fn append(&self, r: &Record) -> Result<(), String>;
    /// Every record. One unreadable record fails the whole read.
    fn read_all(&self) -> Result<Vec<Record>, String>;
}

fn decode(key: &str, body: &[u8]) -> Result<Record, String> {
    let v: Value = serde_json::from_slice(body).map_err(|_| "erase_log_invalid:json".to_string())?;
    let r = Record::parse(&v)?;
    if r.key() != key {
        return Err("erase_log_invalid:key".into());
    }
    Ok(r)
}

impl EraseLog for S3Client {
    fn append(&self, r: &Record) -> Result<(), String> {
        let key = r.key();
        let body = r.to_json().to_string();
        match self.put_if_absent(&key, body.as_bytes()) {
            Ok(()) => Ok(()),
            Err(S3Error::Status(412)) => {
                let there = decode(&key, &self.get(&key).map_err(|e| e.to_string())?)?;
                if there == *r { Ok(()) } else { Err("erase_log_conflict".into()) }
            }
            Err(e) => Err(e.to_string()),
        }
    }

    fn read_all(&self) -> Result<Vec<Record>, String> {
        let (mut out, mut token) = (Vec::new(), None);
        loop {
            let page = self.list(PREFIX, None, token.as_deref()).map_err(|e| e.to_string())?;
            for o in page.objects {
                out.push(decode(&o.key, &self.get(&o.key).map_err(|e| e.to_string())?)?);
            }
            token = page.next;
            if token.is_none() {
                return Ok(out);
            }
        }
    }
}

pub struct Settings {
    pub client: S3Client,
    pub retention_days: i64,
}

fn host_of(endpoint: &str) -> Option<String> {
    let rest = endpoint.strip_prefix("https://").or_else(|| endpoint.strip_prefix("http://"))?;
    let authority = rest.split('/').next()?.to_ascii_lowercase();
    (!authority.is_empty() && !authority.contains('@')).then_some(authority)
}

/// `AURA_ERASE_LOG_*`. Refuses the product's own object store and the backup bucket.
pub fn settings(env: impl Fn(&str) -> Option<String>) -> Result<Settings, String> {
    let get = |k: &str| env(k).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let need = |k: &str| get(k).ok_or_else(|| format!("{k} required"));
    let endpoint = need("AURA_ERASE_LOG_S3_ENDPOINT")?;
    let bucket = need("AURA_ERASE_LOG_S3_BUCKET")?;
    let key_id = need("AURA_ERASE_LOG_S3_ACCESS_KEY_ID")?;
    let secret = need("AURA_ERASE_LOG_S3_SECRET_ACCESS_KEY")?;
    let region = get("AURA_ERASE_LOG_S3_REGION").unwrap_or_else(|| "us-east-1".into());
    let host = host_of(&endpoint).ok_or("AURA_ERASE_LOG_S3_ENDPOINT must be http(s)://host[:port]")?;
    let name = host.rsplit_once(':').map_or(host.as_str(), |(h, _)| h);
    let inside = name == "rustfs"
        || name.starts_with("rustfs.")
        || name.ends_with(".svc")
        || name.ends_with(".cluster.local")
        || get("AURA_S3_ENDPOINT").and_then(|e| host_of(&e)).is_some_and(|h| h == host);
    if inside {
        return Err("AURA_ERASE_LOG_S3_ENDPOINT must be outside the cluster".into());
    }
    if bucket == BUCKET || get("AURA_BACKUP_S3_BUCKET").is_some_and(|b| b == bucket) {
        return Err("AURA_ERASE_LOG_S3_BUCKET must be a bucket of its own".into());
    }
    let retention_days = match get("AURA_ERASE_LOG_RETENTION_DAYS") {
        None => RETENTION_DAYS,
        Some(s) => s.parse::<i64>().ok().filter(|n| *n > 0).ok_or("AURA_ERASE_LOG_RETENTION_DAYS must be a number > 0")?,
    };
    Ok(Settings { client: S3Client::new(&endpoint, &region, &key_id, &secret, &bucket), retention_days })
}

#[cfg(test)]
pub(crate) mod fake {
    use super::*;
    use chrono::Duration;
    use std::cell::{Cell, RefCell};
    use std::collections::BTreeMap;

    #[derive(Default)]
    pub struct Log {
        pub objects: RefCell<BTreeMap<String, Value>>,
        pub down: Cell<bool>,
    }
    impl EraseLog for Log {
        fn append(&self, r: &Record) -> Result<(), String> {
            if self.down.get() {
                return Err("s3_status:503".into());
            }
            let mut o = self.objects.borrow_mut();
            match o.get(&r.key()) {
                Some(v) if Record::parse(v)? != *r => Err("erase_log_conflict".into()),
                Some(_) => Ok(()),
                None => {
                    o.insert(r.key(), r.to_json());
                    Ok(())
                }
            }
        }
        fn read_all(&self) -> Result<Vec<Record>, String> {
            if self.down.get() {
                return Err("s3_status:503".into());
            }
            self.objects.borrow().iter().map(|(k, v)| decode(k, v.to_string().as_bytes())).collect()
        }
    }

    pub fn record(request: &str, tenant: &str, user: Option<&str>, hours_ago: i64) -> Record {
        let at = Utc::now() - Duration::hours(hours_ago);
        Record {
            request_id: request.into(),
            tenant_id: tenant.into(),
            scope: if user.is_some() { "user" } else { "tenant" }.into(),
            subject_hash: subject_hash(request, user.unwrap_or(tenant)),
            approved_at: at,
            execute_after: at + Duration::hours(24),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    const R: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const T: &str = "11111111-1111-4111-8111-111111111111";

    #[test]
    fn a_record_has_exactly_six_fields() {
        let r = fake::record(R, T, Some("alice"), 30);
        let v = r.to_json();
        assert_eq!(v.as_object().unwrap().len(), 6);
        assert!(!v.to_string().contains("alice"));
        assert_eq!(decode(&r.key(), v.to_string().as_bytes()).unwrap(), r);
        assert!(decode("erase-log/other.json", v.to_string().as_bytes()).is_err());
        let mut extra = v.clone();
        extra["principal_id"] = json!("alice");
        assert!(Record::parse(&extra).is_err());
        let mut early = v.clone();
        early["execute_after"] = v["approved_at"].clone();
        assert!(Record::parse(&early).is_err());
        let mut hash = v;
        hash["subject_hash"] = json!("h");
        assert!(Record::parse(&hash).is_err());
    }

    #[test]
    fn settings_require_a_separate_outside_bucket() {
        let base: HashMap<&str, &str> = HashMap::from([
            ("AURA_ERASE_LOG_S3_ENDPOINT", "https://s3.example.com"),
            ("AURA_ERASE_LOG_S3_BUCKET", "erase-log"),
            ("AURA_ERASE_LOG_S3_ACCESS_KEY_ID", "k"),
            ("AURA_ERASE_LOG_S3_SECRET_ACCESS_KEY", "s"),
            ("AURA_S3_ENDPOINT", "http://rustfs.aura.svc.cluster.local:9000"),
            ("AURA_BACKUP_S3_BUCKET", "backups"),
        ]);
        let with = |k: &'static str, v: &'static str| {
            let mut m = base.clone();
            m.insert(k, v);
            settings(|k| m.get(k).map(|s| s.to_string()))
        };
        assert_eq!(settings(|k| base.get(k).map(|s| s.to_string())).unwrap().retention_days, 90);
        assert!(settings(|_| None).is_err());
        assert!(with("AURA_ERASE_LOG_S3_SECRET_ACCESS_KEY", "").is_err());
        assert!(with("AURA_ERASE_LOG_S3_ENDPOINT", "http://rustfs.aura.svc.cluster.local:9000").is_err());
        assert!(with("AURA_ERASE_LOG_S3_ENDPOINT", "http://minio.aura.svc:9000").is_err());
        assert!(with("AURA_ERASE_LOG_S3_BUCKET", "aura-content").is_err());
        assert!(with("AURA_ERASE_LOG_S3_BUCKET", "backups").is_err());
        assert!(with("AURA_ERASE_LOG_RETENTION_DAYS", "0").is_err());
    }
}
