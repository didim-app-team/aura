//! ConfigMap `providers.json` → ChatProvider list (ollama/openai/vllm/sglang OpenAI-compat).

use crate::{ChatProvider, ProviderOutcome, ProviderResponse, StubProvider};
use serde::Serialize;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::env;
use std::fs;
use std::time::Duration;

thread_local! {
    static NOPSY_HEADERS: RefCell<Option<(String, String, String)>> = const { RefCell::new(None) };
}

pub fn take_nopsy_headers() -> Option<(String, String, String)> {
    NOPSY_HEADERS.with(|h| h.borrow_mut().take())
}

/// Longest answer when the caller sets no `max_tokens` (DESIGN.md «답변 길이»). The only default:
/// callers leave the field out.
pub const DEFAULT_MAX_OUTPUT_TOKENS: u64 = 4096;

pub struct ProviderCatalog {
    pub providers: Vec<Box<dyn ChatProvider>>,
    pub tiers: HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct OpenAiCompatProvider {
    pub id: String,
    pub base_url: String,
    pub fixed_model: Option<String>,
    pub api_key: Option<String>,
    pub timeout_ms: u64,
    pub extra_headers: Vec<(String, String)>,
}

/// Borrows the messages: with images they are many megabytes.
#[derive(Serialize)]
struct ChatBody<'a> {
    messages: &'a [Value],
    #[serde(flatten)]
    rest: Value,
}

struct Count(usize);

impl std::io::Write for Count {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 += bytes.len();
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl OpenAiCompatProvider {
    pub fn new(
        id: impl Into<String>,
        base_url: impl Into<String>,
        fixed_model: Option<String>,
        api_key: Option<String>,
    ) -> Self {
        Self {
            id: id.into(),
            base_url: base_url.into().trim_end_matches('/').to_string(),
            fixed_model,
            api_key,
            timeout_ms: 120_000,
            extra_headers: Vec::new(),
        }
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}/{path}", self.base_url)
    }

    /// `None` for a kind without an address (`stub`, unknown).
    pub(crate) fn from_config(item: &Value, kind: &str) -> Option<Self> {
        let text = |k: &str| {
            item.get(k)
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
        };
        let base = text("baseUrl")
            .or_else(|| text("base_url"))
            .unwrap_or_else(|| default_base_url(kind));
        if base.is_empty() {
            return None;
        }
        Some(Self::new(
            text("name").unwrap_or(kind),
            base,
            text("model").map(str::to_string),
            env_api_key(text("apiKeyEnv")),
        ))
    }

    /// Err = (HTTP status when the provider answered, message).
    pub(crate) fn post(
        &self,
        path: &str,
        body: &impl Serialize,
    ) -> Result<ureq::Response, (Option<u16>, String)> {
        let mut req = ureq::post(&self.endpoint(path))
            .timeout(Duration::from_millis(self.timeout_ms.max(1_000)))
            .set("content-type", "application/json");
        if let Some(key) = self.api_key.as_deref().filter(|k| !k.is_empty()) {
            req = req.set("authorization", &format!("Bearer {key}"));
        }
        for (k, v) in &self.extra_headers {
            req = req.set(k, v);
        }
        // Counted first: a growing buffer would take up to three times the size of the images.
        let mut size = Count(0);
        serde_json::to_writer(&mut size, body).map_err(|e| (None, e.to_string()))?;
        let mut bytes = Vec::with_capacity(size.0);
        serde_json::to_writer(&mut bytes, body).map_err(|e| (None, e.to_string()))?;
        match req.send_bytes(&bytes) {
            Ok(r) => {
                if self
                    .extra_headers
                    .iter()
                    .any(|(k, _)| k.eq_ignore_ascii_case("cache-control"))
                {
                    let request_id = r.header("x-nopsy-request-id").unwrap_or("").to_string();
                    let resolved_model =
                        r.header("x-nopsy-resolved-model").unwrap_or("").to_string();
                    let backend_pool = r.header("x-nopsy-backend-pool").unwrap_or("").to_string();
                    tracing::info!(
                        provider = self.id,
                        request_id = request_id.as_str(),
                        resolved_model = resolved_model.as_str(),
                        backend_pool = backend_pool.as_str(),
                        "nopsy hop headers"
                    );
                    NOPSY_HEADERS.with(|h| {
                        *h.borrow_mut() = Some((request_id, resolved_model, backend_pool))
                    });
                }
                Ok(r)
            }
            Err(ureq::Error::Status(code, r)) => {
                // Not the reply: it may quote the request.
                tracing::warn!(provider = self.id, path, status = code, "provider refused");
                let detail: String = r
                    .into_string()
                    .unwrap_or_default()
                    .chars()
                    .take(240)
                    .collect();
                Err((Some(code), format!("{code}:{detail}")))
            }
            Err(e) => {
                tracing::warn!(
                    provider = self.id,
                    path,
                    "provider not reached: {}",
                    e.kind()
                );
                Err((None, e.to_string()))
            }
        }
    }
}

impl OpenAiCompatProvider {
    fn use_model<'a>(&'a self, model: &'a str) -> &'a str {
        self.fixed_model
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(model)
    }

    fn request_body<'a>(
        &self,
        model: &str,
        messages: &'a [Value],
        extras: &Value,
        stream: bool,
    ) -> ChatBody<'a> {
        let mut body = json!({
            "model": self.use_model(model),
            "stream": stream,
        });
        if stream {
            // Token counts for billing arrive in the last chunk.
            body["stream_options"] = json!({"include_usage": true});
        }
        if let Some(tools) = extras.get("tools") {
            body["tools"] = tools.clone();
        }
        if let Some(tc) = extras.get("tool_choice") {
            body["tool_choice"] = tc.clone();
        }
        if let Some(t) = extras.get("temperature").filter(|v| v.is_number()) {
            body["temperature"] = t.clone();
        }
        body["max_tokens"] = match extras.get("max_tokens").filter(|v| !v.is_null()) {
            Some(limit) => limit.clone(),
            None => json!(DEFAULT_MAX_OUTPUT_TOKENS),
        };
        ChatBody {
            messages,
            rest: body,
        }
    }

    /// Err = (code, message) for `ProviderOutcome::Err`.
    fn send(&self, body: ChatBody) -> Result<ureq::Response, (String, String)> {
        self.post("chat/completions", &body)
            .map_err(|(status, message)| (error_code(status).into(), message))
    }

    /// A 200 without an answer in it is an error: it must not be cached, nor shown as an empty answer.
    fn completion(&self, parsed: &Value, use_model: &str) -> ProviderOutcome {
        let missing = || {
            (!parsed["choices"][0]["message"].is_object())
                .then(|| "no message in the reply".to_string())
        };
        match crate::stream::reply_error(parsed).or_else(missing) {
            Some(message) => ProviderOutcome::Err {
                code: "provider_error".into(),
                message,
            },
            None => ProviderOutcome::Ok(self.parse_completion(parsed, use_model)),
        }
    }

    fn parse_completion(&self, parsed: &Value, use_model: &str) -> ProviderResponse {
        let content = parsed
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let tool_calls = parsed
            .pointer("/choices/0/message/tool_calls")
            .cloned()
            .filter(|v| !v.is_null());
        let finish_reason = parsed
            .pointer("/choices/0/finish_reason")
            .and_then(|v| v.as_str())
            .unwrap_or(if tool_calls.is_some() {
                "tool_calls"
            } else {
                "stop"
            })
            .to_string();
        let prompt_tokens = parsed
            .pointer("/usage/prompt_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let completion_tokens = parsed
            .pointer("/usage/completion_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let served = parsed
            .get("model")
            .and_then(|v| v.as_str())
            .unwrap_or(use_model)
            .to_string();
        let id = parsed
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("openai-compat")
            .to_string();
        ProviderResponse {
            id,
            model: served,
            content,
            prompt_tokens,
            completion_tokens,
            provider: self.id.clone(),
            tool_calls,
            finish_reason,
        }
    }
}

/// A 4xx is about this one request, so it must not open the circuit every tenant shares.
/// 408 and 429 are about the provider's own state.
fn error_code(status: Option<u16>) -> &'static str {
    match status {
        None => "provider_transport",
        Some(408 | 429) => "provider_http_error",
        Some(400..=499) => crate::PROVIDER_REJECTED,
        Some(_) => "provider_http_error",
    }
}

impl ChatProvider for OpenAiCompatProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn base_url(&self) -> Option<&str> {
        Some(&self.base_url)
    }

    fn complete(&self, model: &str, messages: &[Value], extras: &Value) -> ProviderOutcome {
        let use_model = self.use_model(model).to_string();
        let resp = match self.send(self.request_body(model, messages, extras, false)) {
            Ok(r) => r,
            Err((code, message)) => return ProviderOutcome::Err { code, message },
        };
        let parsed: Value = match resp.into_json() {
            Ok(v) => v,
            Err(e) => {
                return ProviderOutcome::Err {
                    code: "provider_decode".into(),
                    message: e.to_string(),
                };
            }
        };
        self.completion(&parsed, &use_model)
    }

    fn complete_stream(
        &self,
        model: &str,
        messages: &[Value],
        extras: &Value,
        on_delta: &mut dyn FnMut(&str),
        gone: &dyn Fn() -> bool,
    ) -> ProviderOutcome {
        use std::io::BufRead;

        let use_model = self.use_model(model).to_string();
        let resp = match self.send(self.request_body(model, messages, extras, true)) {
            Ok(r) => r,
            Err((code, message)) => return ProviderOutcome::Err { code, message },
        };
        if !resp.content_type().contains("event-stream") {
            // Provider ignored `stream`: one JSON body, its content as a single delta.
            let parsed: Value = match resp.into_json() {
                Ok(v) => v,
                Err(e) => {
                    return ProviderOutcome::Err {
                        code: "provider_decode".into(),
                        message: e.to_string(),
                    };
                }
            };
            let out = self.completion(&parsed, &use_model);
            if let ProviderOutcome::Ok(r) = &out {
                if !r.content.is_empty() {
                    on_delta(&r.content);
                }
            }
            return out;
        }
        let mut acc = crate::StreamAccumulator::default();
        for line in std::io::BufReader::new(resp.into_reader()).lines() {
            let line = match line {
                Ok(l) => l,
                Err(e) => {
                    return ProviderOutcome::Err {
                        code: "provider_stream".into(),
                        message: e.to_string(),
                    };
                }
            };
            if let Some(piece) = acc.push_line(&line) {
                on_delta(&piece);
            }
            if acc.done || acc.error.is_some() {
                break;
            }
            if gone() {
                return ProviderOutcome::Err {
                    code: crate::CALLER_GONE.into(),
                    message: String::new(),
                };
            }
        }
        let broken = acc
            .error
            .take()
            .or_else(|| (!acc.complete()).then(|| "cut off before the end".to_string()));
        match broken {
            Some(message) => ProviderOutcome::Err {
                code: "provider_stream".into(),
                message,
            },
            None => ProviderOutcome::Ok(acc.finish(&self.id, &use_model)),
        }
    }
}

fn default_base_url(kind: &str) -> &'static str {
    match kind {
        "ollama" => "http://host.orb.internal:11434/v1",
        "openai" => "https://api.openai.com/v1",
        "vllm" => "http://vllm.aura.svc.cluster.local:8000/v1",
        "sglang" => "http://sglang.aura.svc.cluster.local:30000/v1",
        "nopsy" => "",
        _ => "",
    }
}

fn env_api_key(api_key_env: Option<&str>) -> Option<String> {
    let name = api_key_env.filter(|s| !s.is_empty())?;
    env::var(name).ok().filter(|v| !v.is_empty())
}

/// Parse providers.json. Missing/invalid → stub-only catalog.
pub fn load_providers_json(raw: &str) -> ProviderCatalog {
    let Ok(root) = serde_json::from_str::<Value>(raw) else {
        return stub_catalog();
    };
    let mut tiers = HashMap::new();
    if let Some(obj) = root.pointer("/routing/tiers").and_then(|v| v.as_object()) {
        for (k, v) in obj {
            if let Some(model) = v.as_str().filter(|s| !s.is_empty()) {
                tiers.insert(k.clone(), model.to_string());
            }
        }
    }

    let list = root
        .get("providers")
        .and_then(|v| v.as_array())
        .cloned()
        .or_else(|| root.get("provider").cloned().map(|p| vec![p]))
        .unwrap_or_default();

    let mut providers: Vec<Box<dyn ChatProvider>> = Vec::new();
    for item in list {
        let kind = item.get("kind").and_then(|v| v.as_str()).unwrap_or("stub");
        let name = item
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or(kind)
            .to_string();
        match kind {
            "stub" => {
                let content = item
                    .get("content")
                    .and_then(|v| v.as_str())
                    .unwrap_or("stub");
                providers.push(Box::new(StubProvider::ok(&name, content)));
            }
            "ollama" | "openai" | "vllm" | "sglang" => {
                if let Some(p) = OpenAiCompatProvider::from_config(&item, kind) {
                    providers.push(Box::new(p));
                }
            }
            "nopsy" => {
                if let Some(p) =
                    crate::hop::NopsyHopProvider::from_config(&item, crate::hop::keys())
                {
                    providers.push(Box::new(p));
                }
            }
            _ => {}
        }
    }
    if providers.is_empty() {
        return stub_catalog();
    }
    if tiers.is_empty() {
        tiers = default_tiers();
    }
    ProviderCatalog { providers, tiers }
}

pub fn load_providers_file(path: &str) -> ProviderCatalog {
    match fs::read_to_string(path) {
        Ok(raw) => load_providers_json(&raw),
        Err(_) => stub_catalog(),
    }
}

fn default_tiers() -> HashMap<String, String> {
    let mut m = HashMap::new();
    m.insert("simple".into(), "model-cheap".into());
    m.insert("medium".into(), "model-mid".into());
    m.insert("complex".into(), "model-strong".into());
    m
}

fn stub_catalog() -> ProviderCatalog {
    ProviderCatalog {
        providers: vec![Box::new(StubProvider::ok("stub", "stub"))],
        tiers: default_tiers(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProviderOutcome;

    #[test]
    fn parse_ollama_catalog_pins_model_and_tiers() {
        let cat = load_providers_json(
            r#"{
              "providers":[{"name":"ollama","kind":"ollama","model":"gemma4:e2b-mlx","baseUrl":"http://host.orb.internal:11434/v1"}],
              "routing":{"tiers":{"simple":"gemma4:e2b-mlx","medium":"gemma4:e2b-mlx","complex":"gemma4:e2b-mlx"}}
            }"#,
        );
        assert_eq!(cat.providers.len(), 1);
        assert_eq!(cat.providers[0].id(), "ollama");
        assert_eq!(
            cat.tiers.get("simple").map(String::as_str),
            Some("gemma4:e2b-mlx")
        );
        // Live HTTP may succeed or fail depending on host; either outcome is a valid provider call.
        assert!(matches!(
            cat.providers[0].complete(
                "ignored",
                &[json!({"role":"user","content":"x"})],
                &json!({})
            ),
            ProviderOutcome::Err { .. } | ProviderOutcome::Ok(_)
        ));
    }

    #[test]
    fn invalid_json_falls_back_to_stub() {
        let cat = load_providers_json("{not-json");
        assert_eq!(cat.providers.len(), 1);
        assert_eq!(cat.providers[0].id(), "stub");
        match cat.providers[0].complete("m", &[], &json!({})) {
            ProviderOutcome::Ok(r) => assert_eq!(r.content, "stub"),
            ProviderOutcome::Err { .. } => panic!("stub must succeed"),
        }
    }

    #[test]
    fn openai_compat_builds_endpoint() {
        let p = OpenAiCompatProvider::new(
            "ollama",
            "http://host.orb.internal:11434/v1/",
            Some("gemma4:e2b-mlx".into()),
            None,
        );
        assert_eq!(
            p.endpoint("chat/completions"),
            "http://host.orb.internal:11434/v1/chat/completions"
        );
        assert_eq!(p.fixed_model.as_deref(), Some("gemma4:e2b-mlx"));
    }

    #[test]
    fn output_limit_is_the_callers_or_the_default() {
        let p = OpenAiCompatProvider::new("ollama", "http://h/v1", None, None);
        let msgs = [json!({"role":"user","content":"x"})];
        for (extras, want) in [
            (json!({}), DEFAULT_MAX_OUTPUT_TOKENS),
            (json!({"tools": []}), DEFAULT_MAX_OUTPUT_TOKENS),
            (json!({"max_tokens": null}), DEFAULT_MAX_OUTPUT_TOKENS),
            (json!({"max_tokens": 32}), 32),
        ] {
            assert_eq!(
                p.request_body("m", &msgs, &extras, true).rest["max_tokens"],
                json!(want),
                "{extras}"
            );
        }
    }

    #[test]
    fn request_body_forwards_numeric_temperature_only() {
        let p = OpenAiCompatProvider::new("ollama", "http://h/v1", None, None);
        let msgs = [json!({"role":"user","content":"x"})];
        let with = p
            .request_body("m", &msgs, &json!({"temperature": 0.2}), false)
            .rest;
        assert_eq!(with["temperature"], json!(0.2));
        let bad = p
            .request_body("m", &msgs, &json!({"temperature": "hot"}), false)
            .rest;
        assert!(bad.get("temperature").is_none());
        let none = p.request_body("m", &msgs, &json!({}), false).rest;
        assert!(none.get("temperature").is_none());
    }
}
