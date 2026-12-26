//! aura-auth — AuthN edge (chat-authn-edge.md).
//!
//! local: bcrypt verify → [`aura_principal::mint_hmac_token`].
//! oidc: oauth2-proxy claims → [`oidc_exchange`] → same HMAC mint.
//! No OIDC/openid client SDK in this crate.

use aura_principal::{mint_hmac_token, Principal, PrincipalError};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use thiserror::Error;

/// Default bcrypt cost for prod/lab. Tests may override via [`hash_password_with_cost`].
pub const BCRYPT_COST: u32 = 12;
/// Fast cost for unit tests only.
pub const BCRYPT_COST_TEST: u32 = 4;
/// Reserved for Evaluations Jobs. Not a login identity (hitl-approval.md §4.5).
pub const EVAL_PRINCIPAL_ID: &str = "aura-eval";

fn reserved_principal(principal_id: &str) -> Result<(), AuthError> {
    if principal_id == EVAL_PRINCIPAL_ID {
        Err(AuthError::BadRequest("principal_reserved"))
    } else {
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credential {
    pub tenant_id: String,
    pub username: String,
    pub principal_id: String,
    pub password_hash: String,
    pub status: CredentialStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CredentialStatus {
    Active,
    Disabled,
}

impl CredentialStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Disabled => "disabled",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "active" => Some(Self::Active),
            "disabled" => Some(Self::Disabled),
            _ => None,
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum AuthError {
    #[error("invalid_credentials")]
    InvalidCredentials,
    #[error("disabled")]
    Disabled,
    #[error("empty_field:{0}")]
    EmptyField(&'static str),
    #[error("bad_request:{0}")]
    BadRequest(&'static str),
    #[error("hash_failed")]
    HashFailed,
    #[error("token_failed")]
    TokenFailed,
    #[error("forbidden")]
    Forbidden,
    #[error("oidc_disabled")]
    OidcDisabled,
    #[error("store:{0}")]
    Store(&'static str),
}

impl From<PrincipalError> for AuthError {
    fn from(_: PrincipalError) -> Self {
        Self::TokenFailed
    }
}

pub fn hash_password(password: &str) -> Result<String, AuthError> {
    hash_password_with_cost(password, BCRYPT_COST)
}

pub fn hash_password_with_cost(password: &str, cost: u32) -> Result<String, AuthError> {
    if password.is_empty() {
        return Err(AuthError::EmptyField("password"));
    }
    bcrypt::hash(password, cost).map_err(|_| AuthError::HashFailed)
}

pub fn verify_password(password: &str, hash: &str) -> Result<bool, AuthError> {
    bcrypt::verify(password, hash).map_err(|_| AuthError::HashFailed)
}

#[derive(Debug, Clone, Deserialize)]
pub struct LoginRequest {
    pub tenant_id: String,
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct LoginResponse {
    pub token: String,
    pub tenant_id: String,
    pub principal_id: String,
    pub exp: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpsertUserRequest {
    pub tenant_id: String,
    pub username: String,
    pub principal_id: String,
    pub password: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ChangePasswordResponse {
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct UpsertUserResponse {
    pub tenant_id: String,
    pub username: String,
    pub principal_id: String,
    pub status: String,
}

pub trait CredentialStore: Send + Sync {
    fn get(&self, tenant_id: &str, username: &str) -> Result<Option<Credential>, AuthError>;
    fn get_by_principal(
        &self,
        tenant_id: &str,
        principal_id: &str,
    ) -> Result<Option<Credential>, AuthError>;
    fn upsert(&self, cred: Credential) -> Result<(), AuthError>;
}

#[derive(Default)]
pub struct MemoryStore {
    inner: Mutex<HashMap<(String, String), Credential>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl CredentialStore for MemoryStore {
    fn get(&self, tenant_id: &str, username: &str) -> Result<Option<Credential>, AuthError> {
        let map = self.inner.lock().map_err(|_| AuthError::Store("lock"))?;
        Ok(map
            .get(&(tenant_id.to_string(), username.to_string()))
            .cloned())
    }

    fn get_by_principal(
        &self,
        tenant_id: &str,
        principal_id: &str,
    ) -> Result<Option<Credential>, AuthError> {
        let map = self.inner.lock().map_err(|_| AuthError::Store("lock"))?;
        Ok(map
            .values()
            .find(|c| c.tenant_id == tenant_id && c.principal_id == principal_id)
            .cloned())
    }

    fn upsert(&self, cred: Credential) -> Result<(), AuthError> {
        let mut map = self.inner.lock().map_err(|_| AuthError::Store("lock"))?;
        map.insert(
            (cred.tenant_id.clone(), cred.username.clone()),
            cred,
        );
        Ok(())
    }
}

fn now_unix() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// True when `s` parses as UUID (hyphenated).
pub fn looks_like_uuid(s: &str) -> bool {
    uuid::Uuid::parse_str(s.trim()).is_ok()
}

/// Resolve login tenant ref: UUID passthrough, else exact case-insensitive name → UUID.
/// 0 or >1 name matches → [`AuthError::InvalidCredentials`] (no leak).
pub fn resolve_tenant_ref(
    input: &str,
    name_matches: &[String],
) -> Result<String, AuthError> {
    let input = input.trim();
    if input.is_empty() {
        return Err(AuthError::EmptyField("tenant_id"));
    }
    if looks_like_uuid(input) {
        return Ok(uuid::Uuid::parse_str(input)
            .map(|u| u.to_string())
            .unwrap_or_else(|_| input.to_string()));
    }
    match name_matches.len() {
        1 => Ok(name_matches[0].clone()),
        _ => Err(AuthError::InvalidCredentials),
    }
}

/// Login: bcrypt verify → HMAC mint. Default TTL 3600s.
/// `tenant_id` on the request must already be a resolved UUID (callers resolve names first).
pub fn login(
    store: &dyn CredentialStore,
    hmac_secret: &str,
    req: &LoginRequest,
    ttl_secs: i64,
) -> Result<LoginResponse, AuthError> {
    let tenant_id = req.tenant_id.trim();
    let username = req.username.trim();
    if tenant_id.is_empty() {
        return Err(AuthError::EmptyField("tenant_id"));
    }
    if !looks_like_uuid(tenant_id) {
        return Err(AuthError::InvalidCredentials);
    }
    if username.is_empty() {
        return Err(AuthError::EmptyField("username"));
    }
    if req.password.is_empty() {
        return Err(AuthError::EmptyField("password"));
    }
    let cred = store
        .get(tenant_id, username)?
        .ok_or(AuthError::InvalidCredentials)?;
    if cred.status == CredentialStatus::Disabled {
        return Err(AuthError::Disabled);
    }
    if !verify_password(&req.password, &cred.password_hash)? {
        return Err(AuthError::InvalidCredentials);
    }
    reserved_principal(&cred.principal_id)?;
    let exp = now_unix().saturating_add(ttl_secs.max(60));
    let token = mint_hmac_token(hmac_secret, tenant_id, &cred.principal_id, Some(exp))?;
    Ok(LoginResponse {
        token,
        tenant_id: tenant_id.to_string(),
        principal_id: cred.principal_id,
        exp,
    })
}

/// Self-service password change for an authenticated principal.
pub fn change_password(
    store: &dyn CredentialStore,
    tenant_id: &str,
    principal_id: &str,
    req: &ChangePasswordRequest,
    bcrypt_cost: u32,
) -> Result<ChangePasswordResponse, AuthError> {
    let tenant_id = tenant_id.trim();
    let principal_id = principal_id.trim();
    if tenant_id.is_empty() {
        return Err(AuthError::EmptyField("tenant_id"));
    }
    if principal_id.is_empty() {
        return Err(AuthError::EmptyField("principal_id"));
    }
    if req.current_password.is_empty() {
        return Err(AuthError::BadRequest("current_password"));
    }
    if req.new_password.is_empty() {
        return Err(AuthError::BadRequest("new_password"));
    }
    if req.new_password == req.current_password {
        return Err(AuthError::BadRequest("same_password"));
    }
    let cred = store
        .get_by_principal(tenant_id, principal_id)?
        .ok_or(AuthError::InvalidCredentials)?;
    if cred.status == CredentialStatus::Disabled {
        return Err(AuthError::Disabled);
    }
    if !verify_password(&req.current_password, &cred.password_hash)? {
        return Err(AuthError::InvalidCredentials);
    }
    let password_hash = hash_password_with_cost(&req.new_password, bcrypt_cost)?;
    store.upsert(Credential {
        tenant_id: cred.tenant_id,
        username: cred.username,
        principal_id: cred.principal_id,
        password_hash,
        status: CredentialStatus::Active,
    })?;
    Ok(ChangePasswordResponse { ok: true })
}

/// Admin upsert: hash password · store. Never returns hash/password.
pub fn upsert_user(
    store: &dyn CredentialStore,
    req: &UpsertUserRequest,
    bcrypt_cost: u32,
) -> Result<UpsertUserResponse, AuthError> {
    let tenant_id = req.tenant_id.trim();
    let username = req.username.trim();
    let principal_id = req.principal_id.trim();
    if tenant_id.is_empty() {
        return Err(AuthError::EmptyField("tenant_id"));
    }
    if username.is_empty() {
        return Err(AuthError::EmptyField("username"));
    }
    if principal_id.is_empty() {
        return Err(AuthError::EmptyField("principal_id"));
    }
    reserved_principal(principal_id)?;
    let password_hash = hash_password_with_cost(&req.password, bcrypt_cost)?;
    store.upsert(Credential {
        tenant_id: tenant_id.to_string(),
        username: username.to_string(),
        principal_id: principal_id.to_string(),
        password_hash,
        status: CredentialStatus::Active,
    })?;
    Ok(UpsertUserResponse {
        tenant_id: tenant_id.to_string(),
        username: username.to_string(),
        principal_id: principal_id.to_string(),
        status: CredentialStatus::Active.as_str().to_string(),
    })
}

/// Verify minted token round-trip helper for tests/smoke.
pub fn principal_from_login(
    hmac_secret: &str,
    resp: &LoginResponse,
) -> Result<Principal, PrincipalError> {
    aura_principal::verify_principal(
        &aura_principal::VerifyMode::Hmac {
            secret: hmac_secret.to_string(),
        },
        Some(&format!("Bearer {}", resp.token)),
        None,
        None,
    )
}

#[derive(Debug, Clone, Deserialize)]
pub struct OidcExchangeRequest {
    pub tenant_id: String,
    pub principal_id: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub groups: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct AuthModeResponse {
    pub mode: String,
    pub oidc_exchange: bool,
    pub oauth2_path: String,
}

/// Constant-time-ish gate compare (length mismatch → false).
pub fn oidc_gate_ok(provided: Option<&str>, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let Some(p) = provided.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    if p.len() != expected.len() {
        return false;
    }
    p.bytes()
        .zip(expected.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// Mint internal HMAC JWT from oauth2-proxy / nginx edge claims (no IdP JWT verify).
pub fn oidc_exchange(
    hmac_secret: &str,
    req: &OidcExchangeRequest,
    ttl_secs: i64,
) -> Result<LoginResponse, AuthError> {
    let tenant_id = req.tenant_id.trim();
    let principal_id = req.principal_id.trim();
    if tenant_id.is_empty() {
        return Err(AuthError::EmptyField("tenant_id"));
    }
    if principal_id.is_empty() {
        return Err(AuthError::EmptyField("principal_id"));
    }
    reserved_principal(principal_id)?;
    let exp = now_unix().saturating_add(ttl_secs.max(60));
    let token = mint_hmac_token(hmac_secret, tenant_id, principal_id, Some(exp))?;
    Ok(LoginResponse {
        token,
        tenant_id: tenant_id.to_string(),
        principal_id: principal_id.to_string(),
        exp,
    })
}

pub fn auth_mode_response(mode: &str, exchange_enabled: bool) -> AuthModeResponse {
    let mode = match mode.trim().to_ascii_lowercase().as_str() {
        "oidc" => "oidc",
        "bypass" => "bypass",
        _ => "local",
    };
    AuthModeResponse {
        mode: mode.to_string(),
        oidc_exchange: exchange_enabled,
        oauth2_path: "/oauth2/".to_string(),
    }
}

pub type SharedStore = Arc<dyn CredentialStore>;

pub mod pg_store;

/// Login against an already-fetched credential (PG path).
pub fn login_with_credential(
    hmac_secret: &str,
    tenant_id: &str,
    password: &str,
    cred: &Credential,
    ttl_secs: i64,
) -> Result<LoginResponse, AuthError> {
    if cred.status == CredentialStatus::Disabled {
        return Err(AuthError::Disabled);
    }
    if !verify_password(password, &cred.password_hash)? {
        return Err(AuthError::InvalidCredentials);
    }
    let exp = now_unix().saturating_add(ttl_secs.max(60));
    let token = mint_hmac_token(hmac_secret, tenant_id, &cred.principal_id, Some(exp))?;
    Ok(LoginResponse {
        token,
        tenant_id: tenant_id.to_string(),
        principal_id: cred.principal_id.clone(),
        exp,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use aura_principal::verify_principal;
    use aura_principal::VerifyMode;

    fn seed(store: &MemoryStore) {
        let hash = hash_password_with_cost("s3cret", BCRYPT_COST_TEST).unwrap();
        store
            .upsert(Credential {
                tenant_id: "11111111-1111-1111-1111-111111111111".into(),
                username: "alice".into(),
                principal_id: "user-alice".into(),
                password_hash: hash,
                status: CredentialStatus::Active,
            })
            .unwrap();
    }

    #[test]
    fn bcrypt_roundtrip() {
        let h = hash_password_with_cost("pw", BCRYPT_COST_TEST).unwrap();
        assert!(verify_password("pw", &h).unwrap());
        assert!(!verify_password("nope", &h).unwrap());
    }

    #[test]
    fn login_ok_mints_verifiable_token() {
        let store = MemoryStore::new();
        seed(&store);
        let resp = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: "11111111-1111-1111-1111-111111111111".into(),
                username: "alice".into(),
                password: "s3cret".into(),
            },
            3600,
        )
        .unwrap();
        assert_eq!(resp.principal_id, "user-alice");
        let p = verify_principal(
            &VerifyMode::Hmac {
                secret: "hmac-test".into(),
            },
            Some(&format!("Bearer {}", resp.token)),
            None,
            None,
        )
        .unwrap();
        assert_eq!(p.tenant_id, "11111111-1111-1111-1111-111111111111");
        assert_eq!(p.principal_id, "user-alice");
    }

    #[test]
    fn login_bad_password() {
        let store = MemoryStore::new();
        seed(&store);
        let err = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: "11111111-1111-1111-1111-111111111111".into(),
                username: "alice".into(),
                password: "wrong".into(),
            },
            3600,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::InvalidCredentials);
    }

    #[test]
    fn login_unknown_user() {
        let store = MemoryStore::new();
        let err = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: "11111111-1111-1111-1111-111111111111".into(),
                username: "ghost".into(),
                password: "x".into(),
            },
            3600,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::InvalidCredentials);
    }

    #[test]
    fn login_disabled() {
        let store = MemoryStore::new();
        let tid = "22222222-2222-4222-8222-222222222222";
        let hash = hash_password_with_cost("s3cret", BCRYPT_COST_TEST).unwrap();
        store
            .upsert(Credential {
                tenant_id: tid.into(),
                username: "bob".into(),
                principal_id: "user-bob".into(),
                password_hash: hash,
                status: CredentialStatus::Disabled,
            })
            .unwrap();
        let err = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: tid.into(),
                username: "bob".into(),
                password: "s3cret".into(),
            },
            3600,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::Disabled);
    }

    #[test]
    fn eval_principal_cannot_be_registered() {
        let store = MemoryStore::new();
        let err = upsert_user(
            &store,
            &UpsertUserRequest {
                tenant_id: "33333333-3333-4333-8333-333333333333".into(),
                username: "eval".into(),
                principal_id: "aura-eval".into(),
                password: "passw0rd".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::BadRequest("principal_reserved"));
    }

    #[test]
    fn upsert_then_login() {
        let store = MemoryStore::new();
        let tid = "33333333-3333-4333-8333-333333333333";
        upsert_user(
            &store,
            &UpsertUserRequest {
                tenant_id: tid.into(),
                username: "carol".into(),
                principal_id: "user-carol".into(),
                password: "passw0rd".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap();
        let resp = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: tid.into(),
                username: "carol".into(),
                password: "passw0rd".into(),
            },
            60,
        )
        .unwrap();
        assert_eq!(resp.principal_id, "user-carol");
    }

    #[test]
    fn upsert_response_has_no_secret_fields() {
        let store = MemoryStore::new();
        let out = upsert_user(
            &store,
            &UpsertUserRequest {
                tenant_id: "tid".into(),
                username: "d".into(),
                principal_id: "u".into(),
                password: "secret".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap();
        let json = serde_json::to_string(&out).unwrap();
        assert!(!json.contains("secret"));
        assert!(!json.contains("password"));
        assert!(!json.contains("$2"));
    }

    #[test]
    fn oidc_exchange_mints_verifiable_token() {
        let resp = oidc_exchange(
            "hmac-test",
            &OidcExchangeRequest {
                tenant_id: "11111111-1111-1111-1111-111111111111".into(),
                principal_id: "oidc-alice".into(),
                email: Some("a@example.com".into()),
                groups: Some(vec!["eng".into()]),
            },
            3600,
        )
        .unwrap();
        assert_eq!(resp.principal_id, "oidc-alice");
        let p = verify_principal(
            &VerifyMode::Hmac {
                secret: "hmac-test".into(),
            },
            Some(&format!("Bearer {}", resp.token)),
            None,
            None,
        )
        .unwrap();
        assert_eq!(p.principal_id, "oidc-alice");
    }

    #[test]
    fn oidc_gate_rejects_mismatch() {
        assert!(oidc_gate_ok(Some("abc"), "abc"));
        assert!(!oidc_gate_ok(Some("ab"), "abc"));
        assert!(!oidc_gate_ok(None, "abc"));
        assert!(!oidc_gate_ok(Some("abc"), ""));
    }

    #[test]
    fn auth_mode_defaults_local() {
        let m = auth_mode_response("OIDC", true);
        assert_eq!(m.mode, "oidc");
        assert!(m.oidc_exchange);
        assert_eq!(m.oauth2_path, "/oauth2/");
        assert_eq!(auth_mode_response("nope", false).mode, "local");
    }

    #[test]
    fn change_password_then_login_with_new() {
        let store = MemoryStore::new();
        seed(&store);
        let tid = "11111111-1111-1111-1111-111111111111";
        change_password(
            &store,
            tid,
            "user-alice",
            &ChangePasswordRequest {
                current_password: "s3cret".into(),
                new_password: "n3wpass".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap();
        let err = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: tid.into(),
                username: "alice".into(),
                password: "s3cret".into(),
            },
            60,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::InvalidCredentials);
        let resp = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: tid.into(),
                username: "alice".into(),
                password: "n3wpass".into(),
            },
            60,
        )
        .unwrap();
        assert_eq!(resp.principal_id, "user-alice");
    }

    #[test]
    fn change_password_rejects_wrong_current() {
        let store = MemoryStore::new();
        seed(&store);
        let err = change_password(
            &store,
            "11111111-1111-1111-1111-111111111111",
            "user-alice",
            &ChangePasswordRequest {
                current_password: "wrong".into(),
                new_password: "n3wpass".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::InvalidCredentials);
    }

    #[test]
    fn change_password_rejects_same_password() {
        let store = MemoryStore::new();
        seed(&store);
        let err = change_password(
            &store,
            "11111111-1111-1111-1111-111111111111",
            "user-alice",
            &ChangePasswordRequest {
                current_password: "s3cret".into(),
                new_password: "s3cret".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::BadRequest("same_password"));
    }

    #[test]
    fn resolve_tenant_ref_uuid_passthrough() {
        let id = resolve_tenant_ref("11111111-1111-4111-8111-111111111111", &[]).unwrap();
        assert_eq!(id, "11111111-1111-4111-8111-111111111111");
        assert!(looks_like_uuid(&id));
    }

    #[test]
    fn resolve_tenant_ref_name_single_match() {
        let id = resolve_tenant_ref(
            "Acme Lab",
            &["11111111-1111-4111-8111-111111111111".into()],
        )
        .unwrap();
        assert_eq!(id, "11111111-1111-4111-8111-111111111111");
    }

    #[test]
    fn resolve_tenant_ref_name_missing_or_ambiguous() {
        assert_eq!(
            resolve_tenant_ref("ghost", &[]).unwrap_err(),
            AuthError::InvalidCredentials
        );
        assert_eq!(
            resolve_tenant_ref("dup", &["a".into(), "b".into()]).unwrap_err(),
            AuthError::InvalidCredentials
        );
        assert_eq!(
            resolve_tenant_ref("not-a-uuid", &[]).unwrap_err(),
            AuthError::InvalidCredentials
        );
    }

    #[test]
    fn login_rejects_non_uuid_tenant_without_resolve() {
        let store = MemoryStore::new();
        seed(&store);
        let err = login(
            &store,
            "hmac-test",
            &LoginRequest {
                tenant_id: "Acme".into(),
                username: "alice".into(),
                password: "s3cret".into(),
            },
            60,
        )
        .unwrap_err();
        assert_eq!(err, AuthError::InvalidCredentials);
    }

    #[test]
    fn change_password_response_has_no_secret() {
        let store = MemoryStore::new();
        seed(&store);
        let out = change_password(
            &store,
            "11111111-1111-1111-1111-111111111111",
            "user-alice",
            &ChangePasswordRequest {
                current_password: "s3cret".into(),
                new_password: "n3wpass".into(),
            },
            BCRYPT_COST_TEST,
        )
        .unwrap();
        let json = serde_json::to_string(&out).unwrap();
        assert!(!json.contains("n3wpass"));
        assert!(!json.contains("password"));
        assert!(out.ok);
    }
}
