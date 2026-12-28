//! OpenBao Transit for hot `content_ref` bodies (ARCHITECTURE §9.3).
//!
//! L0 kid keeps colons (`tenant:{id}:user:{id}:v{N}`). Transit key names cannot, so `:` is stored as `.`.
//! User keys are created as their own Transit keys — never derived from the tenant key.

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;
use thiserror::Error;

pub const ALG: &str = "AES-256-GCM";

#[derive(Debug, Error, PartialEq, Eq)]
pub enum TransitError {
    #[error("transit_unconfigured")]
    Unconfigured,
    #[error("kid_invalid")]
    KidInvalid,
    #[error("transit_http:{0}")]
    Http(String),
    #[error("key_destroyed")]
    KeyDestroyed,
    #[error("decrypt_failed")]
    DecryptFailed,
}

pub trait Transit: Send + Sync {
    fn encrypt(&self, kid: &str, plaintext: &[u8]) -> Result<Vec<u8>, TransitError>;
    fn decrypt(&self, kid: &str, ciphertext: &[u8]) -> Result<Vec<u8>, TransitError>;
    fn destroy_kid(&self, kid: &str) -> Result<(), TransitError>;
    fn list_names(&self) -> Result<Vec<String>, TransitError>;
    fn invalidate(&self, _kid: &str) {}
}

pub fn user_kid(tenant_id: &str, user_id: &str, n: u32) -> String {
    format!("tenant:{tenant_id}:user:{user_id}:v{n}")
}

pub fn tenant_kid(tenant_id: &str, n: u32) -> String {
    format!("tenant:{tenant_id}:v{n}")
}

/// Transit key name for a L0 kid. Colons become dots; other characters must already be legal.
pub fn transit_name(kid: &str) -> Result<String, TransitError> {
    if kid.is_empty() || kid.contains('/') {
        return Err(TransitError::KidInvalid);
    }
    let name = kid.replace(':', ".");
    if !regex_name(&name) {
        return Err(TransitError::KidInvalid);
    }
    Ok(name)
}

fn regex_name(name: &str) -> bool {
    let b = name.as_bytes();
    if b.is_empty() {
        return false;
    }
    let alnum = |c: u8| c.is_ascii_alphanumeric();
    if !alnum(b[0]) || !alnum(b[b.len() - 1]) {
        return false;
    }
    b.iter()
        .all(|c| alnum(*c) || *c == b'.' || *c == b'_' || *c == b'-')
}

pub fn parse_kid(kid: &str) -> Result<Kid, TransitError> {
    let parts: Vec<&str> = kid.split(':').collect();
    match parts.as_slice() {
        ["tenant", tenant, ver] if ver.starts_with('v') => {
            let n = ver[1..].parse::<u32>().map_err(|_| TransitError::KidInvalid)?;
            if n < 1 || tenant.is_empty() {
                return Err(TransitError::KidInvalid);
            }
            Ok(Kid {
                tenant_id: (*tenant).to_string(),
                user_id: None,
                version: n,
            })
        }
        ["tenant", tenant, "user", user, ver] if ver.starts_with('v') => {
            let n = ver[1..].parse::<u32>().map_err(|_| TransitError::KidInvalid)?;
            if n < 1 || tenant.is_empty() || user.is_empty() {
                return Err(TransitError::KidInvalid);
            }
            Ok(Kid {
                tenant_id: (*tenant).to_string(),
                user_id: Some((*user).to_string()),
                version: n,
            })
        }
        _ => Err(TransitError::KidInvalid),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Kid {
    pub tenant_id: String,
    pub user_id: Option<String>,
    pub version: u32,
}

pub fn names_for_erase(tenant_id: &str, user_id: Option<&str>, listed: &[String]) -> Vec<String> {
    let tenant_prefix = format!("tenant.{tenant_id}.");
    let user_prefix = user_id.map(|u| format!("tenant.{tenant_id}.user.{u}."));
    listed
        .iter()
        .filter(|name| match &user_prefix {
            Some(p) => name.starts_with(p),
            None => name.starts_with(&tenant_prefix) || *name == &format!("tenant.{tenant_id}.v1"),
        })
        .cloned()
        .collect()
}

/// In-memory Transit used by unit tests. Ciphertext is bound to the Transit key name.
#[derive(Default)]
pub struct MockTransit {
    keys: Mutex<HashSet<String>>,
    destroyed: Mutex<HashSet<String>>,
}

impl MockTransit {
    pub fn new() -> Self {
        Self::default()
    }
}

impl Transit for MockTransit {
    fn encrypt(&self, kid: &str, plaintext: &[u8]) -> Result<Vec<u8>, TransitError> {
        let name = transit_name(kid)?;
        parse_kid(kid)?;
        if self.destroyed.lock().unwrap().contains(&name) {
            return Err(TransitError::KeyDestroyed);
        }
        self.keys.lock().unwrap().insert(name.clone());
        let mut out = format!("mock:v1:{name}:").into_bytes();
        out.extend_from_slice(plaintext);
        Ok(out)
    }

    fn decrypt(&self, kid: &str, ciphertext: &[u8]) -> Result<Vec<u8>, TransitError> {
        let name = transit_name(kid)?;
        parse_kid(kid)?;
        if self.destroyed.lock().unwrap().contains(&name) {
            return Err(TransitError::KeyDestroyed);
        }
        if !self.keys.lock().unwrap().contains(&name) {
            return Err(TransitError::DecryptFailed);
        }
        let prefix = format!("mock:v1:{name}:").into_bytes();
        if !ciphertext.starts_with(&prefix) {
            return Err(TransitError::DecryptFailed);
        }
        Ok(ciphertext[prefix.len()..].to_vec())
    }

    fn destroy_kid(&self, kid: &str) -> Result<(), TransitError> {
        let name = transit_name(kid)?;
        self.keys.lock().unwrap().remove(&name);
        self.destroyed.lock().unwrap().insert(name);
        Ok(())
    }

    fn list_names(&self) -> Result<Vec<String>, TransitError> {
        Ok(self.keys.lock().unwrap().iter().cloned().collect())
    }
}

pub struct HttpTransit {
    addr: String,
    token: String,
    mount: String,
}

impl HttpTransit {
    pub fn from_env() -> Result<Self, TransitError> {
        let addr = std::env::var("AURA_OPENBAO_ADDR")
            .ok()
            .filter(|s| !s.is_empty())
            .ok_or(TransitError::Unconfigured)?;
        let token = std::env::var("AURA_OPENBAO_TOKEN")
            .ok()
            .filter(|s| !s.is_empty())
            .ok_or(TransitError::Unconfigured)?;
        let mount = std::env::var("AURA_TRANSIT_MOUNT")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "transit".into());
        Ok(Self { addr, token, mount })
    }

    fn url(&self, path: &str) -> String {
        // Vault/OpenBao HTTP API: {addr}/v1/{mount}/{path} — same as Node/Python envTransit.
        format!(
            "{}/v1/{}/{}",
            self.addr.trim_end_matches('/'),
            self.mount.trim_matches('/'),
            path.trim_start_matches('/')
        )
    }

    fn agent() -> ureq::Agent {
        ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .build()
    }

    fn request(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, TransitError> {
        let url = self.url(path);
        let req = Self::agent()
            .request(method, &url)
            .set("X-Vault-Token", &self.token);
        let resp = match body {
            Some(v) => req
                .set("Content-Type", "application/json")
                .send_string(&v.to_string()),
            None => req.call(),
        }
        .map_err(|e| TransitError::Http(e.to_string()))?;
        if resp.status() == 204 {
            return Ok(json!({}));
        }
        let text = resp
            .into_string()
            .map_err(|e| TransitError::Http(e.to_string()))?;
        if text.trim().is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_str(&text).map_err(|e| TransitError::Http(e.to_string()))
    }

    fn ensure_key(&self, name: &str) -> Result<(), TransitError> {
        let _ = self.request(
            "POST",
            &format!("keys/{name}"),
            Some(json!({"type": "aes256-gcm96"})),
        );
        self.request(
            "POST",
            &format!("keys/{name}/config"),
            Some(json!({"deletion_allowed": true})),
        )?;
        Ok(())
    }
}

impl Transit for HttpTransit {
    fn encrypt(&self, kid: &str, plaintext: &[u8]) -> Result<Vec<u8>, TransitError> {
        parse_kid(kid)?;
        let name = transit_name(kid)?;
        self.ensure_key(&name)?;
        let body = self.request(
            "POST",
            &format!("encrypt/{name}"),
            Some(json!({"plaintext": B64.encode(plaintext)})),
        )?;
        let ct = body["data"]["ciphertext"]
            .as_str()
            .ok_or_else(|| TransitError::Http("ciphertext_missing".into()))?;
        Ok(ct.as_bytes().to_vec())
    }

    fn decrypt(&self, kid: &str, ciphertext: &[u8]) -> Result<Vec<u8>, TransitError> {
        parse_kid(kid)?;
        let name = transit_name(kid)?;
        let ct = std::str::from_utf8(ciphertext).map_err(|_| TransitError::DecryptFailed)?;
        let body = self.request(
            "POST",
            &format!("decrypt/{name}"),
            Some(json!({"ciphertext": ct})),
        )?;
        let pt = body["data"]["plaintext"]
            .as_str()
            .ok_or(TransitError::DecryptFailed)?;
        B64.decode(pt).map_err(|_| TransitError::DecryptFailed)
    }

    fn destroy_kid(&self, kid: &str) -> Result<(), TransitError> {
        parse_kid(kid)?;
        let name = transit_name(kid)?;
        match self.request("DELETE", &format!("keys/{name}"), None) {
            Ok(_) => Ok(()),
            Err(TransitError::Http(msg)) if msg.contains("404") => Ok(()),
            Err(e) => Err(e),
        }
    }

    fn list_names(&self) -> Result<Vec<String>, TransitError> {
        let body = self.request("GET", "keys?list=true", None)?;
        Ok(body["data"]["keys"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default())
    }
}

/// Destroy every Transit key that belongs to this erase subject, then drop any local cache.
pub fn shred_subject<T: Transit>(
    transit: &T,
    tenant_id: &str,
    user_id: Option<&str>,
) -> Result<usize, TransitError> {
    let listed = transit.list_names()?;
    let mut names = names_for_erase(tenant_id, user_id, &listed);
    // Always attempt the current v1 kid even if LIST missed a never-used key.
    let current = match user_id {
        Some(u) => transit_name(&user_kid(tenant_id, u, 1))?,
        None => transit_name(&tenant_kid(tenant_id, 1))?,
    };
    if !names.iter().any(|n| n == &current) {
        names.push(current);
    }
    let mut n = 0;
    for name in names {
        let kid = name.replace('.', ":");
        transit.destroy_kid(&kid)?;
        transit.invalidate(&kid);
        n += 1;
    }
    Ok(n)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kid_maps_colons_to_dots() {
        let kid = user_kid("11111111-1111-4111-8111-111111111111", "user-1", 1);
        assert_eq!(
            transit_name(&kid).unwrap(),
            "tenant.11111111-1111-4111-8111-111111111111.user.user-1.v1"
        );
        parse_kid(&kid).unwrap();
        parse_kid(&tenant_kid("t1", 1)).unwrap();
        assert!(parse_kid("tenant:t1:v0").is_err());
        assert!(transit_name("bad/kid").is_err());
    }

    #[test]
    fn mock_roundtrip_and_shred() {
        let t = MockTransit::new();
        let kid = user_kid("ten", "alice", 1);
        let ct = t.encrypt(&kid, b"hello pii").unwrap();
        assert_ne!(ct, b"hello pii");
        assert_eq!(t.decrypt(&kid, &ct).unwrap(), b"hello pii");
        shred_subject(&t, "ten", Some("alice")).unwrap();
        assert_eq!(t.decrypt(&kid, &ct).unwrap_err(), TransitError::KeyDestroyed);
    }

    #[test]
    fn user_key_is_not_the_tenant_key() {
        let t = MockTransit::new();
        let user = user_kid("ten", "alice", 1);
        let ten = tenant_kid("ten", 1);
        let ct = t.encrypt(&user, b"secret").unwrap();
        t.encrypt(&ten, b"other").unwrap();
        assert!(t.decrypt(&ten, &ct).is_err());
    }

    #[test]
    fn erase_lists_user_or_tenant_keys() {
        let listed = vec![
            "tenant.ten.user.alice.v1".into(),
            "tenant.ten.user.bob.v1".into(),
            "tenant.ten.v1".into(),
            "tenant.other.v1".into(),
        ];
        let user = names_for_erase("ten", Some("alice"), &listed);
        assert_eq!(user, vec!["tenant.ten.user.alice.v1"]);
        let ten = names_for_erase("ten", None, &listed);
        assert!(ten.contains(&"tenant.ten.v1".into()));
        assert!(ten.contains(&"tenant.ten.user.alice.v1".into()));
        assert!(ten.contains(&"tenant.ten.user.bob.v1".into()));
        assert!(!ten.iter().any(|n| n.contains("other")));
    }

    #[test]
    fn http_transit_url_matches_vault_api() {
        let t = HttpTransit {
            addr: "http://openbao.example:8200/".into(),
            token: "t".into(),
            mount: "transit".into(),
        };
        // Node/Python envTransit use `{addr}/v1/{mount}/{path}` for the same env.
        assert_eq!(
            t.url("encrypt/tenant.ten.user.alice.v1"),
            "http://openbao.example:8200/v1/transit/encrypt/tenant.ten.user.alice.v1"
        );
        assert_eq!(
            t.url("keys?list=true"),
            "http://openbao.example:8200/v1/transit/keys?list=true"
        );
        assert_eq!(
            t.url("/decrypt/tenant.ten.v1"),
            "http://openbao.example:8200/v1/transit/decrypt/tenant.ten.v1"
        );
    }
}
