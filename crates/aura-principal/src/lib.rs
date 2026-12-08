//! Shared principal verification (ARCHITECTURE · chat-authn-edge.md).
//!
//! AuthN edge issues tokens. Gateway / control-admin call [`verify_principal`]
//! only — no OIDC client code here.

use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use thiserror::Error;

type HmacSha256 = Hmac<Sha256>;

/// Verified caller identity consumed by Gateway and control-admin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Principal {
    pub tenant_id: String,
    pub principal_id: String,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum PrincipalError {
    #[error("missing_token")]
    MissingToken,
    #[error("invalid_token")]
    InvalidToken,
    #[error("expired_token")]
    ExpiredToken,
    #[error("empty_field:{0}")]
    EmptyField(&'static str),
}

/// Verification mode.
#[derive(Debug, Clone)]
pub enum VerifyMode {
    /// Prod/lab signed internal JWT-like: `base64url(json).hex(hmac)`.
    Hmac { secret: String },
    /// Lab only: trust `X-Aura-*` headers when bypass enabled.
    BypassHeaders,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Claims {
    tenant_id: String,
    principal_id: String,
    #[serde(default)]
    exp: Option<i64>,
}

fn b64url_encode(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(data)
}

fn b64url_decode(s: &str) -> Result<Vec<u8>, PrincipalError> {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|_| PrincipalError::InvalidToken)
}

fn sign(secret: &str, payload: &str) -> Result<String, PrincipalError> {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).map_err(|_| PrincipalError::InvalidToken)?;
    mac.update(payload.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Mint a lab/internal token (edge AuthN or tests). Not an OIDC access token.
pub fn mint_hmac_token(
    secret: &str,
    tenant_id: &str,
    principal_id: &str,
    exp_unix: Option<i64>,
) -> Result<String, PrincipalError> {
    if tenant_id.trim().is_empty() {
        return Err(PrincipalError::EmptyField("tenant_id"));
    }
    if principal_id.trim().is_empty() {
        return Err(PrincipalError::EmptyField("principal_id"));
    }
    let claims = Claims {
        tenant_id: tenant_id.to_string(),
        principal_id: principal_id.to_string(),
        exp: exp_unix,
    };
    let json = serde_json::to_vec(&claims).map_err(|_| PrincipalError::InvalidToken)?;
    let body = b64url_encode(&json);
    let sig = sign(secret, &body)?;
    Ok(format!("{body}.{sig}"))
}

fn now_unix() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Verify bearer token or lab header bypass → [`Principal`].
pub fn verify_principal(
    mode: &VerifyMode,
    authorization: Option<&str>,
    tenant_header: Option<&str>,
    principal_header: Option<&str>,
) -> Result<Principal, PrincipalError> {
    match mode {
        VerifyMode::BypassHeaders => {
            let tenant_id = tenant_header.unwrap_or("").trim();
            let principal_id = principal_header.unwrap_or("").trim();
            if tenant_id.is_empty() {
                return Err(PrincipalError::EmptyField("tenant_id"));
            }
            if principal_id.is_empty() {
                return Err(PrincipalError::EmptyField("principal_id"));
            }
            Ok(Principal {
                tenant_id: tenant_id.to_string(),
                principal_id: principal_id.to_string(),
            })
        }
        VerifyMode::Hmac { secret } => {
            let raw = authorization
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or(PrincipalError::MissingToken)?;
            let token = raw
                .strip_prefix("Bearer ")
                .or_else(|| raw.strip_prefix("bearer "))
                .unwrap_or(raw);
            let (body, sig) = token.split_once('.').ok_or(PrincipalError::InvalidToken)?;
            let expect = sign(secret, body)?;
            if !constant_time_eq(sig.as_bytes(), expect.as_bytes()) {
                return Err(PrincipalError::InvalidToken);
            }
            let bytes = b64url_decode(body)?;
            let claims: Claims =
                serde_json::from_slice(&bytes).map_err(|_| PrincipalError::InvalidToken)?;
            if let Some(exp) = claims.exp {
                if exp < now_unix() {
                    return Err(PrincipalError::ExpiredToken);
                }
            }
            if claims.tenant_id.trim().is_empty() {
                return Err(PrincipalError::EmptyField("tenant_id"));
            }
            if claims.principal_id.trim().is_empty() {
                return Err(PrincipalError::EmptyField("principal_id"));
            }
            Ok(Principal {
                tenant_id: claims.tenant_id,
                principal_id: claims.principal_id,
            })
        }
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Resolve mode from env-style flags (no IdP SDK).
pub fn mode_from_env(bypass: bool, hmac_secret: Option<String>) -> VerifyMode {
    if bypass {
        VerifyMode::BypassHeaders
    } else {
        VerifyMode::Hmac {
            secret: hmac_secret.unwrap_or_else(|| "aura-dev-hmac-change-me".into()),
        }
    }
}

/// HTTP entry: prefer Bearer HMAC token; else lab headers when `allow_header_fallback`.
pub fn resolve_http_principal(
    authorization: Option<&str>,
    tenant_header: Option<&str>,
    principal_header: Option<&str>,
    hmac_secret: &str,
    allow_header_fallback: bool,
) -> Result<Principal, PrincipalError> {
    let auth = authorization.map(str::trim).filter(|s| !s.is_empty());
    if let Some(raw) = auth {
        let token = raw
            .strip_prefix("Bearer ")
            .or_else(|| raw.strip_prefix("bearer "))
            .unwrap_or(raw);
        if token.contains('.') {
            return verify_principal(
                &VerifyMode::Hmac {
                    secret: hmac_secret.to_string(),
                },
                Some(raw),
                None,
                None,
            );
        }
    }
    if allow_header_fallback {
        return verify_principal(
            &VerifyMode::BypassHeaders,
            None,
            tenant_header,
            principal_header,
        );
    }
    Err(PrincipalError::MissingToken)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mint_and_verify_hmac() {
        let tok = mint_hmac_token("s3cret", "t1", "u1", None).unwrap();
        let p = verify_principal(
            &VerifyMode::Hmac {
                secret: "s3cret".into(),
            },
            Some(&format!("Bearer {tok}")),
            None,
            None,
        )
        .unwrap();
        assert_eq!(p.tenant_id, "t1");
        assert_eq!(p.principal_id, "u1");
    }

    #[test]
    fn rejects_forged_sig() {
        let tok = mint_hmac_token("s3cret", "t1", "u1", None).unwrap();
        let bad = format!("{}.deadbeef", tok.split_once('.').unwrap().0);
        let err = verify_principal(
            &VerifyMode::Hmac {
                secret: "s3cret".into(),
            },
            Some(&bad),
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(err, PrincipalError::InvalidToken);
    }

    #[test]
    fn rejects_expired() {
        let tok = mint_hmac_token("s3cret", "t1", "u1", Some(1)).unwrap();
        let err = verify_principal(
            &VerifyMode::Hmac {
                secret: "s3cret".into(),
            },
            Some(&tok),
            None,
            None,
        )
        .unwrap_err();
        assert_eq!(err, PrincipalError::ExpiredToken);
    }

    #[test]
    fn bypass_headers_lab() {
        let p = verify_principal(
            &VerifyMode::BypassHeaders,
            None,
            Some("tenant-a"),
            Some("user-b"),
        )
        .unwrap();
        assert_eq!(
            p,
            Principal {
                tenant_id: "tenant-a".into(),
                principal_id: "user-b".into(),
            }
        );
    }

    #[test]
    fn bypass_requires_headers() {
        let err = verify_principal(&VerifyMode::BypassHeaders, None, Some("t"), None).unwrap_err();
        assert_eq!(err, PrincipalError::EmptyField("principal_id"));
    }

    #[test]
    fn mode_from_env_bypass() {
        assert!(matches!(
            mode_from_env(true, None),
            VerifyMode::BypassHeaders
        ));
    }
}
