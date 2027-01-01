//! OTel attribute allowlist + secret masking (ARCHITECTURE §9.2 · §9.9).
//! Parity with `services/otel/{mask,attributes}.js` · `services/otel/python` ·
//! `services/otel/testdata/attr-policy.json`.

use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;
use thiserror::Error;

pub mod trace;

pub const MASK: &str = "***";
pub const MAX_CONTENT_CHARS: usize = 8192;

/// Prompt/response content — exported only for tenant opt-in (§9.9).
pub const CONTENT_ATTR_KEYS: [&str; 4] =
    ["input.value", "output.value", "input.mime_type", "output.mime_type"];
pub const CONTENT_ATTR_PREFIXES: [&str; 2] = ["llm.input_messages.", "llm.output_messages."];

#[derive(Debug, Clone, Copy, Default)]
pub struct SanitizeOptions {
    pub capture_content: bool,
}

pub fn is_content_key(key: &str) -> bool {
    CONTENT_ATTR_KEYS.contains(&key) || CONTENT_ATTR_PREFIXES.iter().any(|p| key.starts_with(p))
}

pub const REQUIRED_CONTEXT_KEYS: [&str; 3] =
    ["aura.tenant_id", "aura.session_id", "aura.run_id"];

fn sensitive_key() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(secrets?|password|passwd|token|api[_-]?key|authorization|credential|private[_-]?key|client[_-]?secret)$",
        )
        .expect("sensitive_key")
    })
}

fn sensitive_value() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?i)\b(postgres(ql)?://[^\s"']+|Bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{8,})\b"#,
        )
        .expect("sensitive_value")
    })
}

fn allowed_keys() -> &'static HashSet<&'static str> {
    static KEYS: OnceLock<HashSet<&'static str>> = OnceLock::new();
    KEYS.get_or_init(|| {
        HashSet::from([
            "aura.tenant_id",
            "aura.session_id",
            "aura.run_id",
            "session.id",
            "openinference.span.kind",
            "aura.agent.name",
            "aura.agent.version",
            "aura.policy.result",
            "aura.error.code",
            "faas.name",
            "aura.function.name",
            "aura.rpc.subject",
            "messaging.system.name",
            "messaging.operation.name",
            "messaging.destination.name",
            "db.system.name",
            "db.operation.name",
            "db.query.summary",
            "db.query.text",
            "db.response.returned_rows",
            "server.address",
            "server.port",
            "error.type",
            "aura.mcp.server",
            "aura.mcp.version",
            "aura.mcp.tool",
            "llm.model_name",
            "llm.provider",
            "llm.token_count.prompt",
            "llm.token_count.completion",
            "llm.token_count.total",
            "llm.ttft_ms",
            "llm.tpot_ms",
            "aura.llm.route",
            "aura.llm.fallback_used",
            "aura.llm.cache_hit",
            "aura.nopsy.request_id",
            "aura.nopsy.resolved_model",
            "aura.nopsy.backend_pool",
            "llm.engine.kind",
            "llm.engine.kv_cache_usage_ratio",
            "llm.engine.queue_waiting",
        ])
    })
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum OtelError {
    #[error("missing_context:{0}")]
    MissingContext(&'static str),
    #[error("disallowed_attr:{0}")]
    DisallowedAttr(String),
    #[error("plaintext_secret_in_attributes")]
    PlaintextSecret,
}

/// Deep-clone JSON with sensitive keys replaced by MASK (Node maskSecrets parity).
pub fn mask_secrets(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(mask_secrets).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if sensitive_key().is_match(k) {
                    out.insert(k.clone(), Value::String(MASK.into()));
                } else {
                    out.insert(k.clone(), mask_secrets(v));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn mask_secrets_for_log(value: &Value) -> String {
    mask_secrets(value).to_string()
}

fn redact_content(raw: Value) -> Value {
    match raw {
        Value::String(s) => {
            let redacted = sensitive_value().replace_all(&s, MASK);
            Value::String(redacted.chars().take(MAX_CONTENT_CHARS).collect())
        }
        other => other,
    }
}

/// Keep allowlisted scalar keys only; run mask_secrets first.
/// Content keys survive only with `capture_content`, redacted and truncated.
pub fn sanitize_attributes(attrs: &Map<String, Value>, opts: &SanitizeOptions) -> Map<String, Value> {
    let masked = match mask_secrets(&Value::Object(attrs.clone())) {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    let mut out = Map::new();
    for (k, v) in masked {
        if matches!(v, Value::Null | Value::Object(_) | Value::Array(_)) {
            continue;
        }
        if is_content_key(&k) {
            if opts.capture_content {
                out.insert(k, redact_content(v));
            }
            continue;
        }
        if allowed_keys().contains(k.as_str()) {
            out.insert(k, v);
        }
    }
    out
}

/// Strict check, in order: disallowed key → missing correlation id → residual
/// plaintext secret in non-content values.
pub fn assert_safe_attributes(
    attrs: &Map<String, Value>,
    opts: &SanitizeOptions,
) -> Result<Map<String, Value>, OtelError> {
    for key in attrs.keys() {
        if !allowed_keys().contains(key.as_str()) && !is_content_key(key) {
            return Err(OtelError::DisallowedAttr(key.clone()));
        }
    }
    let clean = sanitize_attributes(attrs, opts);
    for &key in &REQUIRED_CONTEXT_KEYS {
        match clean.get(key) {
            None | Some(Value::Null) => return Err(OtelError::MissingContext(key)),
            Some(Value::String(s)) if s.is_empty() => {
                return Err(OtelError::MissingContext(key));
            }
            Some(_) => {}
        }
    }
    for (key, value) in &clean {
        if !is_content_key(key) && sensitive_value().is_match(&value.to_string()) {
            return Err(OtelError::PlaintextSecret);
        }
    }
    Ok(clean)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mask_secrets_parity_with_node_fixture() {
        let nested = json!({
            "tenant_id": "t1",
            "api_key": "sk-live-xyz",
            "cfg": { "token": "bearer-abc", "ok": 1 },
            "secrets": { "db": "postgres://u:p@h" },
            "nested": { "authorization": "Basic x", "label": "safe" },
            "password": "hunter2",
        });
        let masked = mask_secrets(&nested);
        assert_eq!(masked["api_key"], MASK);
        assert_eq!(masked["password"], MASK);
        assert_eq!(masked["secrets"], MASK);
        assert_eq!(masked["cfg"]["token"], MASK);
        assert_eq!(masked["cfg"]["ok"], 1);
        assert_eq!(masked["nested"]["authorization"], MASK);
        assert_eq!(masked["nested"]["label"], "safe");
        assert_eq!(masked["tenant_id"], "t1");
        assert_ne!(nested["api_key"], MASK);

        let log = mask_secrets_for_log(&json!({"client_secret":"x","count":2}));
        assert!(log.contains(MASK));
        assert!(!log.contains('x'));

        assert_eq!(mask_secrets(&Value::Null), Value::Null);
        assert_eq!(
            mask_secrets(&json!([{"token":"t"}])),
            json!([{"token": MASK}])
        );
    }

    #[test]
    fn sanitize_drops_disallowed_and_requires_context() {
        let mut attrs = Map::new();
        attrs.insert("aura.tenant_id".into(), json!("t1"));
        attrs.insert("aura.session_id".into(), json!("s1"));
        attrs.insert("aura.run_id".into(), json!("r1"));
        attrs.insert("api_key".into(), json!("secret"));
        attrs.insert("db.query.parameter".into(), json!("nope"));

        let clean = sanitize_attributes(&attrs, &SanitizeOptions::default());
        assert_eq!(clean.get("aura.tenant_id").unwrap(), "t1");
        assert!(clean.get("api_key").is_none());
        assert!(clean.get("db.query.parameter").is_none());

        assert!(assert_safe_attributes(&attrs, &SanitizeOptions::default()).is_err()); // disallowed keys on input

        let mut ok = Map::new();
        ok.insert("aura.tenant_id".into(), json!("t1"));
        ok.insert("aura.session_id".into(), json!("s1"));
        ok.insert("aura.run_id".into(), json!("r1"));
        ok.insert("faas.name".into(), json!("aura-memory-recall"));
        assert!(assert_safe_attributes(&ok, &SanitizeOptions::default()).is_ok());
    }

    fn expand(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                if let Some(Value::Array(rep)) = map.get("$repeat") {
                    let unit = rep[0].as_str().unwrap();
                    let count = rep[1].as_u64().unwrap() as usize;
                    return Value::String(unit.repeat(count));
                }
                Value::Object(map.iter().map(|(k, v)| (k.clone(), expand(v))).collect())
            }
            other => other.clone(),
        }
    }

    /// Shared Node·Rust·Python parity cases.
    #[test]
    fn attr_policy_fixture_parity() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../services/otel/testdata/attr-policy.json"
        ))
        .unwrap();
        assert_eq!(fixture["mask"], MASK);
        assert_eq!(fixture["max_content_chars"], MAX_CONTENT_CHARS);
        for case in fixture["cases"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input = expand(&case["input"]).as_object().unwrap().clone();
            let opts = SanitizeOptions {
                capture_content: case["capture_content"].as_bool().unwrap(),
            };
            match (case["mode"].as_str().unwrap(), case.get("error")) {
                ("sanitize", _) => assert_eq!(
                    Value::Object(sanitize_attributes(&input, &opts)),
                    expand(&case["expect"]),
                    "{name}"
                ),
                (_, Some(err)) => assert_eq!(
                    assert_safe_attributes(&input, &opts).unwrap_err().to_string(),
                    err.as_str().unwrap(),
                    "{name}"
                ),
                _ => assert_eq!(
                    Value::Object(assert_safe_attributes(&input, &opts).unwrap()),
                    expand(&case["expect"]),
                    "{name}"
                ),
            }
        }
    }
}
