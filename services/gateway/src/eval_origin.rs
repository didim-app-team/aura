//! Eval principal is not enough: the caller must be the eval Job SA (hitl-approval.md §4.5).

use crate::approval::EVAL_PRINCIPAL_ID;
use crate::GatewayError;

pub const EVAL_JOB_TOKEN_HEADER: &str = "x-aura-eval-job-token";
pub const EVAL_JOB_AUDIENCE: &str = "aura-gateway";
pub const EVAL_JOB_USERNAME: &str = "system:serviceaccount:aura:aura-eval-job";

/// People pass through. `aura-eval` is allowed only when TokenReview named the Job SA.
pub fn eval_job_allowed(principal_id: &str, job_username: Option<&str>) -> Result<(), GatewayError> {
    if principal_id != EVAL_PRINCIPAL_ID {
        return Ok(());
    }
    match job_username {
        Some(EVAL_JOB_USERNAME) => Ok(()),
        _ => Err(GatewayError::bad("eval_job_required", 401)),
    }
}

const SA_TOKEN: &str = "/var/run/secrets/kubernetes.io/serviceaccount/token";
const SA_CA: &str = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";

/// Ask the API server who presented the Job token. Missing cluster identity fails closed.
pub async fn review_eval_job_token(token: &str) -> Result<String, GatewayError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(GatewayError::bad("eval_job_required", 401));
    }
    let host = std::env::var("KUBERNETES_SERVICE_HOST").unwrap_or_default();
    if host.is_empty() {
        return Err(GatewayError::bad("eval_job_unverified", 503));
    }
    let port = std::env::var("KUBERNETES_SERVICE_PORT").unwrap_or_else(|_| "443".into());
    let ca = std::fs::read(SA_CA).map_err(|_| GatewayError::bad("eval_job_unverified", 503))?;
    let bearer = std::fs::read_to_string(SA_TOKEN).map_err(|_| GatewayError::bad("eval_job_unverified", 503))?;
    let cert = reqwest::Certificate::from_pem(&ca).map_err(|_| GatewayError::bad("eval_job_unverified", 503))?;
    let client = reqwest::Client::builder()
        .add_root_certificate(cert)
        .build()
        .map_err(|_| GatewayError::bad("eval_job_unverified", 503))?;
    let url = format!("https://{host}:{port}/apis/authentication.k8s.io/v1/tokenreviews");
    let body = serde_json::json!({
        "apiVersion": "authentication.k8s.io/v1",
        "kind": "TokenReview",
        "spec": { "token": token, "audiences": [EVAL_JOB_AUDIENCE] }
    });
    let resp = client
        .post(url)
        .bearer_auth(bearer.trim())
        .json(&body)
        .send()
        .await
        .map_err(|_| GatewayError::bad("eval_job_unverified", 503))?;
    if !resp.status().is_success() {
        return Err(GatewayError::bad("eval_job_unverified", 503));
    }
    let out: serde_json::Value = resp.json().await.map_err(|_| GatewayError::bad("eval_job_unverified", 503))?;
    token_review_username(&out)
}

pub fn token_review_username(out: &serde_json::Value) -> Result<String, GatewayError> {
    let status = out.get("status").cloned().unwrap_or(serde_json::Value::Null);
    if status.get("authenticated").and_then(|v| v.as_bool()) != Some(true) {
        return Err(GatewayError::bad("eval_job_required", 401));
    }
    let audiences = status.get("audiences").and_then(|v| v.as_array()).cloned().unwrap_or_default();
    if !audiences.iter().any(|a| a.as_str() == Some(EVAL_JOB_AUDIENCE)) {
        return Err(GatewayError::bad("eval_job_required", 401));
    }
    status
        .pointer("/user/username")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| GatewayError::bad("eval_job_required", 401))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eval_principal_needs_the_eval_job_identity() {
        assert!(eval_job_allowed("aura-eval", Some(EVAL_JOB_USERNAME)).is_ok());
        assert_eq!(
            eval_job_allowed("aura-eval", None).unwrap_err().message,
            "eval_job_required"
        );
        assert_eq!(
            eval_job_allowed("aura-eval", Some("system:serviceaccount:aura:default"))
                .unwrap_err()
                .status,
            401
        );
        assert!(eval_job_allowed("user-1", None).is_ok());
    }

    #[test]
    fn token_review_must_name_the_job_audience() {
        let ok = serde_json::json!({
            "status": {
                "authenticated": true,
                "audiences": ["aura-gateway"],
                "user": { "username": EVAL_JOB_USERNAME }
            }
        });
        assert_eq!(token_review_username(&ok).unwrap(), EVAL_JOB_USERNAME);
        let wrong_aud = serde_json::json!({
            "status": { "authenticated": true, "audiences": ["https://kubernetes.default.svc"], "user": { "username": EVAL_JOB_USERNAME } }
        });
        assert_eq!(token_review_username(&wrong_aud).unwrap_err().message, "eval_job_required");
    }
}
