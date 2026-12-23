//! Who is calling (chat-authn-edge.md). Tokens are issued at the edge; the Gateway only verifies.

use crate::Principal;
use aura_principal::{verify_principal, VerifyMode};

/// In the repository manifests: anybody can read it, so anybody can sign with it.
const REPO_SECRET: &str = "aura-dev-hmac-change-me";

pub struct Authn {
    mode: VerifyMode,
}

impl Authn {
    /// `AURA_AUTHN_BYPASS` · `AURA_HMAC_SECRET` (the one aura-auth signs with).
    /// Only an explicit `1`/`true` trusts headers, and a missing secret stops the start.
    pub fn from_vars(bypass: Option<&str>, secret: Option<&str>) -> Result<Self, String> {
        let mode = match (bypass.map(str::trim), secret.map(str::trim)) {
            (Some("1" | "true"), _) => VerifyMode::BypassHeaders,
            (_, Some(s)) if !s.is_empty() => VerifyMode::Hmac { secret: s.into() },
            _ => return Err("AURA_HMAC_SECRET not set (AURA_AUTHN_BYPASS=1 is for labs only)".into()),
        };
        Ok(Self { mode })
    }

    pub fn warning(&self) -> Option<&'static str> {
        match &self.mode {
            VerifyMode::BypassHeaders => {
                Some("AURA_AUTHN_BYPASS is on — request headers alone decide who is calling and who approved")
            }
            VerifyMode::Hmac { secret } if secret == REPO_SECRET => {
                Some("AURA_HMAC_SECRET is the public default — anybody can sign a token")
            }
            VerifyMode::Hmac { .. } => None,
        }
    }

    /// Empty when not verified: every handler answers that with 401 (`validate_principal`).
    /// With tokens on, the `X-Aura-*` headers are not read at all.
    pub fn principal(
        &self,
        authorization: Option<&str>,
        tenant_header: Option<&str>,
        principal_header: Option<&str>,
    ) -> Principal {
        match verify_principal(&self.mode, authorization, tenant_header, principal_header) {
            Ok(p) => Principal { id: p.principal_id, tenant_id: p.tenant_id },
            Err(_) => Principal { id: String::new(), tenant_id: String::new() },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::validate_principal;
    use aura_principal::mint_hmac_token;

    fn tokens() -> Authn {
        Authn::from_vars(None, Some("s3cret")).unwrap()
    }

    #[test]
    fn headers_alone_are_not_a_caller() {
        let p = tokens().principal(None, Some("t1"), Some("owner"));
        assert_eq!(validate_principal(Some(&p)).unwrap_err().status, 401);
    }

    #[test]
    fn the_token_wins_over_the_headers() {
        let t = mint_hmac_token("s3cret", "t1", "u1", None).unwrap();
        let p = tokens().principal(Some(&format!("Bearer {t}")), Some("t2"), Some("owner"));
        assert_eq!((p.tenant_id.as_str(), p.id.as_str()), ("t1", "u1"));
    }

    #[test]
    fn a_bad_token_never_falls_back_to_the_headers() {
        let other = mint_hmac_token("other", "t1", "owner", None).unwrap();
        let old = mint_hmac_token("s3cret", "t1", "owner", Some(1)).unwrap();
        for t in [other.as_str(), old.as_str(), "ops-dev-token", ""] {
            let p = tokens().principal(Some(&format!("Bearer {t}")), Some("t1"), Some("owner"));
            assert!(p.id.is_empty(), "{t}");
        }
    }

    #[test]
    fn bypass_needs_an_explicit_yes() {
        for v in [None, Some(""), Some("0"), Some("false"), Some("off")] {
            assert!(Authn::from_vars(v, None).is_err(), "{v:?}");
            let a = Authn::from_vars(v, Some("s3cret")).unwrap();
            assert!(a.principal(None, Some("t"), Some("u")).id.is_empty(), "{v:?}");
        }
        let lab = Authn::from_vars(Some("1"), None).unwrap();
        assert_eq!(lab.principal(None, Some("t"), Some("u")).id, "u");
        assert!(lab.warning().is_some());
    }

    #[test]
    fn warns_about_the_repository_secret() {
        assert!(Authn::from_vars(None, Some(REPO_SECRET)).unwrap().warning().is_some());
        assert!(tokens().warning().is_none());
    }
}
