//! `aura + nopsy` 홉: 테넌트 VirtualKey · `Cache-Control: no-store` · `kind: nopsy`.

use crate::embeddings::EmbeddingBackend;
use crate::providers::OpenAiCompatProvider;
use crate::{ChatProvider, ProviderOutcome, PROVIDER_REJECTED};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex, OnceLock};

static KEYS: OnceLock<Arc<NopsyKeyBook>> = OnceLock::new();

pub fn keys() -> Arc<NopsyKeyBook> {
    KEYS.get_or_init(NopsyKeyBook::from_env).clone()
}

pub const KEY_MISSING: &str = "nopsy_key_missing";
pub const VIRTUAL_MODEL: &str = "nopsy_virtual_model";

/// 테넌트 → Nopsy VirtualKey. 요청마다 파일을 다시 읽는다.
pub struct NopsyKeyBook {
    path: Option<String>,
    inner: Mutex<KeyState>,
}

struct KeyState {
    tenants: HashMap<String, String>,
}

impl NopsyKeyBook {
    pub fn from_env() -> Arc<Self> {
        let path = std::env::var("AURA_NOPSY_KEYS_FILE")
            .ok()
            .filter(|s| !s.is_empty());
        Self::from_path(path)
    }

    pub fn from_path(path: Option<String>) -> Arc<Self> {
        let book = Self {
            path,
            inner: Mutex::new(KeyState {
                tenants: HashMap::new(),
            }),
        };
        book.reload();
        Arc::new(book)
    }

    pub fn from_map(tenants: HashMap<String, String>) -> Arc<Self> {
        Arc::new(Self {
            path: None,
            inner: Mutex::new(KeyState { tenants }),
        })
    }

    pub fn token(&self, tenant_id: &str) -> Option<String> {
        self.reload();
        self.inner.lock().unwrap().tenants.get(tenant_id).cloned()
    }

    fn reload(&self) {
        let Some(path) = &self.path else { return };
        let Ok(raw) = fs::read_to_string(path) else {
            return;
        };
        let mut st = self.inner.lock().unwrap();
        if let Some(map) = parse_keys(&raw) {
            st.tenants = map;
        }
    }
}

fn parse_keys(raw: &str) -> Option<HashMap<String, String>> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let obj = v
        .get("tenants")
        .and_then(Value::as_object)
        .or_else(|| v.as_object())?;
    Some(
        obj.iter()
            .filter_map(|(k, v)| {
                v.as_str()
                    .filter(|s| !s.is_empty())
                    .map(|s| (k.clone(), s.to_string()))
            })
            .collect(),
    )
}

pub struct NopsyHopProvider {
    pub inner: OpenAiCompatProvider,
    pub keys: Arc<NopsyKeyBook>,
}

impl NopsyHopProvider {
    pub fn from_config(item: &Value, keys: Arc<NopsyKeyBook>) -> Option<Self> {
        let mut inner = OpenAiCompatProvider::from_config(item, "nopsy")?;
        inner.fixed_model = None;
        inner.extra_headers = vec![("cache-control".into(), "no-store".into())];
        Some(Self { inner, keys })
    }

    fn keyed(&self, tenant_id: &str) -> Result<OpenAiCompatProvider, Box<ProviderOutcome>> {
        let Some(token) = self.keys.token(tenant_id) else {
            return Err(Box::new(ProviderOutcome::Err {
                code: KEY_MISSING.into(),
                message: KEY_MISSING.into(),
            }));
        };
        let mut p = self.inner.clone();
        p.api_key = Some(token);
        Ok(p)
    }
}

impl ChatProvider for NopsyHopProvider {
    fn id(&self) -> &str {
        self.inner.id()
    }

    fn base_url(&self) -> Option<&str> {
        Some(&self.inner.base_url)
    }

    fn complete(&self, model: &str, messages: &[Value], extras: &Value) -> ProviderOutcome {
        self.complete_tenant("", model, messages, extras)
    }

    fn complete_tenant(
        &self,
        tenant_id: &str,
        model: &str,
        messages: &[Value],
        extras: &Value,
    ) -> ProviderOutcome {
        match self.keyed(tenant_id) {
            Ok(p) => match reject_virtual(&self.inner.base_url, p.api_key.as_deref(), model) {
                Ok(()) => p.complete(model, messages, extras),
                Err(e) => *e,
            },
            Err(e) => *e,
        }
    }

    fn complete_stream(
        &self,
        model: &str,
        messages: &[Value],
        extras: &Value,
        on_delta: &mut dyn FnMut(&str),
        gone: &dyn Fn() -> bool,
    ) -> ProviderOutcome {
        self.complete_stream_tenant("", model, messages, extras, on_delta, gone)
    }

    fn complete_stream_tenant(
        &self,
        tenant_id: &str,
        model: &str,
        messages: &[Value],
        extras: &Value,
        on_delta: &mut dyn FnMut(&str),
        gone: &dyn Fn() -> bool,
    ) -> ProviderOutcome {
        match self.keyed(tenant_id) {
            Ok(p) => match reject_virtual(&self.inner.base_url, p.api_key.as_deref(), model) {
                Ok(()) => p.complete_stream(model, messages, extras, on_delta, gone),
                Err(e) => *e,
            },
            Err(e) => *e,
        }
    }
}

impl EmbeddingBackend for NopsyHopProvider {
    fn call(&self, model: &str, inputs: &[String]) -> Result<Value, (Option<u16>, String)> {
        self.call_tenant("", model, inputs)
    }

    fn call_tenant(
        &self,
        tenant_id: &str,
        model: &str,
        inputs: &[String],
    ) -> Result<Value, (Option<u16>, String)> {
        let Some(token) = self.keys.token(tenant_id) else {
            return Err((Some(403), KEY_MISSING.into()));
        };
        if let Err(e) = reject_virtual(&self.inner.base_url, Some(&token), model) {
            let status = hop_status(e_code(&e), e_message(&e)).or(Some(502));
            return Err((status, e_code(&e).into()));
        }
        let mut p = self.inner.clone();
        p.api_key = Some(token);
        p.call(model, inputs)
    }

    fn hop_passthrough_4xx(&self) -> bool {
        true
    }
}

pub fn nopsy_base_from_json(raw: &str) -> Option<String> {
    let root: Value = serde_json::from_str(raw).ok()?;
    let list = root.get("providers").and_then(Value::as_array)?;
    list.iter()
        .find(|p| p.get("kind").and_then(Value::as_str) == Some("nopsy"))
        .and_then(|p| {
            p.get("baseUrl")
                .or_else(|| p.get("base_url"))
                .and_then(Value::as_str)
                .map(|s| s.trim_end_matches('/').to_string())
        })
}

fn nopsy_models_raw(base_url: &str, token: &str) -> Result<Value, (u16, String)> {
    let url = format!("{}/models", base_url.trim_end_matches('/'));
    match ureq::get(&url)
        .set("authorization", &format!("Bearer {token}"))
        .set("cache-control", "no-store")
        .call()
    {
        Ok(r) => r.into_json().map_err(|e| (502, e.to_string())),
        Err(ureq::Error::Status(code, _)) => Err((code, "nopsy_models".into())),
        Err(_) => Err((502, "nopsy_unreachable".into())),
    }
}

pub fn nopsy_models(base_url: &str, token: &str) -> Result<Value, (u16, String)> {
    let mut body = nopsy_models_raw(base_url, token)?;
    if let Some(data) = body.get_mut("data").and_then(Value::as_array_mut) {
        data.retain(|m| m.get("x_nopsy_virtual") != Some(&Value::Bool(true)));
    }
    Ok(body)
}

fn is_virtual(body: &Value, model: &str) -> bool {
    body.get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|m| {
            m.get("id").and_then(Value::as_str) == Some(model)
                && m.get("x_nopsy_virtual") == Some(&Value::Bool(true))
        })
}

fn reject_virtual(
    base_url: &str,
    token: Option<&str>,
    model: &str,
) -> Result<(), Box<ProviderOutcome>> {
    let Some(token) = token.filter(|s| !s.is_empty()) else {
        return Err(Box::new(ProviderOutcome::Err {
            code: KEY_MISSING.into(),
            message: KEY_MISSING.into(),
        }));
    };
    match nopsy_models_raw(base_url, token) {
        Ok(body) if is_virtual(&body, model) => Err(Box::new(ProviderOutcome::Err {
            code: VIRTUAL_MODEL.into(),
            message: VIRTUAL_MODEL.into(),
        })),
        Ok(_) => Ok(()),
        Err((status @ (401 | 403), message)) => Err(Box::new(ProviderOutcome::Err {
            code: PROVIDER_REJECTED.into(),
            message: format!("{status}:{message}"),
        })),
        Err((_, message)) => Err(Box::new(ProviderOutcome::Err {
            code: "provider_http_error".into(),
            message,
        })),
    }
}

fn e_code(out: &ProviderOutcome) -> &str {
    match out {
        ProviderOutcome::Err { code, .. } => code,
        ProviderOutcome::Ok(_) => "",
    }
}

fn e_message(out: &ProviderOutcome) -> &str {
    match out {
        ProviderOutcome::Err { message, .. } => message,
        ProviderOutcome::Ok(_) => "",
    }
}

pub fn hop_status(code: &str, message: &str) -> Option<u16> {
    if code == KEY_MISSING {
        return Some(403);
    }
    if code == VIRTUAL_MODEL {
        return Some(400);
    }
    if code == PROVIDER_REJECTED {
        return message
            .split(':')
            .next()
            .and_then(|s| s.parse().ok())
            .or(Some(400));
    }
    None
}
