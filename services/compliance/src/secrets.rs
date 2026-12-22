//! Personal secret values in K8s (ns `aura-mcp-secrets`). The worker's role can only delete.

use sha2::{Digest, Sha256};
use std::time::Duration;

pub trait SecretStore {
    /// Gone already is fine.
    fn delete(&self, name: &str) -> Result<(), String>;
}

/// The name control-admin gives a personal secret (`personalSecretName` in inputs-admin.js).
/// Checked before deleting: a shared secret lives in the same namespace and can never match.
pub fn personal_secret_name(tenant: &str, principal: &str, id: &str) -> String {
    let h = Sha256::digest(format!("{tenant}|{principal}|{id}").as_bytes());
    let hex: String = h.iter().take(12).map(|b| format!("{b:02x}")).collect();
    format!("aus-{hex}")
}

pub struct K8s {
    rt: tokio::runtime::Runtime,
    http: reqwest::Client,
    api: String,
    namespace: String,
    token_path: String,
}

impl K8s {
    /// `AURA_K8S_API` and `AURA_K8S_TOKEN_DIR` override the in-cluster defaults.
    pub fn from_env() -> Result<Self, String> {
        let env = |k: &str, d: &str| std::env::var(k).ok().filter(|s| !s.is_empty()).unwrap_or_else(|| d.into());
        let dir = env("AURA_K8S_TOKEN_DIR", "/var/run/secrets/kubernetes.io/serviceaccount");
        let ca = std::fs::read(format!("{dir}/ca.crt")).map_err(|e| format!("k8s ca.crt: {e}"))?;
        let ca = reqwest::Certificate::from_pem(&ca).map_err(|e| format!("k8s ca.crt: {e}"))?;
        Ok(Self {
            rt: tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| e.to_string())?,
            http: client()
                .add_root_certificate(ca)
                .build()
                .map_err(|e| e.to_string())?,
            api: env("AURA_K8S_API", "https://kubernetes.default.svc"),
            namespace: env("AURA_USER_SECRETS_NAMESPACE", "aura-mcp-secrets"),
            token_path: format!("{dir}/token"),
        })
    }
}

fn client() -> reqwest::ClientBuilder {
    reqwest::Client::builder().timeout(Duration::from_secs(10))
}

impl SecretStore for K8s {
    fn delete(&self, name: &str) -> Result<(), String> {
        // Read every time: the token is rotated.
        let token = std::fs::read_to_string(&self.token_path).map_err(|e| format!("k8s token: {e}"))?;
        let url = format!("{}/api/v1/namespaces/{}/secrets/{name}", self.api, self.namespace);
        // `send` inside the block: it starts its timer at once, which needs the runtime.
        let sent = self.rt.block_on(async { self.http.delete(url).bearer_auth(token.trim()).send().await });
        match sent.map_err(|e| format!("k8s: {}", e.without_url()))?.status().as_u16() {
            200 | 202 | 404 => Ok(()),
            s => Err(format!("k8s_status:{s}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// Against a real socket, with the client settings of `from_env`.
    #[test]
    fn deletes_by_name() {
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let token_path = std::env::temp_dir().join(format!("aura-erase-token-{}", server.local_addr().unwrap().port()));
        std::fs::write(&token_path, "tok\n").unwrap();
        let k8s = K8s {
            rt: tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap(),
            http: client().build().unwrap(),
            api: format!("http://{}", server.local_addr().unwrap()),
            namespace: "ns".into(),
            token_path: token_path.to_str().unwrap().into(),
        };
        let answers = std::thread::spawn(move || {
            ["200 OK", "404 Not Found", "403 Forbidden"].map(|status| {
                let (mut c, _) = server.accept().unwrap();
                let mut buf = [0; 2048];
                let n = c.read(&mut buf).unwrap();
                write!(c, "HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n").unwrap();
                String::from_utf8_lossy(&buf[..n]).to_lowercase()
            })
        });
        let got = [(); 3].map(|_| k8s.delete("aus-1"));
        assert_eq!(got, [Ok(()), Ok(()), Err("k8s_status:403".to_string())]);
        let seen = answers.join().unwrap();
        assert!(seen[0].starts_with("delete /api/v1/namespaces/ns/secrets/aus-1 "), "{}", seen[0]);
        assert!(seen[0].contains("authorization: bearer tok\r\n"));
        std::fs::remove_file(token_path).unwrap();
    }

    /// Vector from `personalSecretName` in services/control/inputs-admin.js (erasures.selftest.js has the same one).
    #[test]
    fn name_matches_control_admin() {
        let n = personal_secret_name("11111111-1111-4111-8111-111111111111", "alice", "22222222-2222-4222-8222-222222222222");
        assert_eq!(n, "aus-73751edf13893d1ff0f1cb3d");
    }
}
