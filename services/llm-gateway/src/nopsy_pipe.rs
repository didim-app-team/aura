//! CanonicalRequest 어댑터 · `nopsy-guardrail` · Aura `ModelRouter`/`EndpointRouter`.

use crate::router::{resolve_route, RouteResult};
use nopsy_cache::policy::{decide, CacheSubject, Ctx, Decision};
use nopsy_cache::{CacheProfile, CacheSettings};
use nopsy_common::{
    detect_modalities, CanonicalRequest, Endpoint, EndpointRouter, GuardrailAction,
    GuardrailEngine, MmLimits, ModelRouter, ModelSpec, OutputGuard, Protocol, Resolution,
    RouteError, Task, TextFilter,
};
use nopsy_guardrail::{
    guard_json, ml_from_settings, validate_images, Guardrail, MediaError, MediaPolicy, MlSettings,
};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

static GUARD: OnceLock<Guardrail> = OnceLock::new();

pub fn guardrail() -> &'static Guardrail {
    GUARD.get_or_init(Guardrail::new)
}

/// `providers.json`의 `guardrail_ml`이 있으면 ML을 켠다. 모델·런타임을 못 읽으면 기동 실패.
pub fn build_guardrail(raw: &str) -> Result<Guardrail, String> {
    let g = Guardrail::new();
    let Ok(root) = serde_json::from_str::<Value>(raw) else {
        return Ok(g);
    };
    let Some(ml) = root.get("guardrail_ml").filter(|v| !v.is_null()) else {
        return Ok(g);
    };
    let settings: MlSettings = serde_json::from_value(ml.clone()).map_err(|e| e.to_string())?;
    Ok(g.with_ml(ml_from_settings(&settings)?))
}

pub fn init_guardrail(raw: &str) -> Result<(), String> {
    let g = build_guardrail(raw)?;
    let _ = GUARD.set(g);
    let _ = MEDIA.set(MediaPolicy::with_hosts(image_hosts(raw)));
    Ok(())
}

/// `providers.json` `allowed_image_hosts`. 생략·잘못된 JSON이면 빈 목록.
pub fn image_hosts(raw: &str) -> Vec<String> {
    let Ok(root) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    root.get("allowed_image_hosts")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect()
}

pub fn canonical_chat(
    request_id: &str,
    tenant_id: &str,
    model: &str,
    body: &Value,
    stream: bool,
) -> CanonicalRequest {
    canonical_chat_owned(request_id, tenant_id, model, body.clone(), stream)
}

/// Move `body` into `CanonicalRequest`. Large image JSON must not be cloned again.
pub fn canonical_chat_owned(
    request_id: &str,
    tenant_id: &str,
    model: &str,
    body: Value,
    stream: bool,
) -> CanonicalRequest {
    let input_modalities = detect_modalities(&body);
    CanonicalRequest {
        request_id: request_id.into(),
        protocol: Protocol::OpenAiChat,
        task: Task::Chat,
        model: model.into(),
        stream,
        body,
        input_modalities,
        audio_bytes: None,
        tenant_id: tenant_id.into(),
        route_hint: None,
        vault_roundtrip: true,
    }
}

pub fn canonical_embeddings(tenant_id: &str, model: &str, body: &Value) -> CanonicalRequest {
    canonical_embeddings_owned(tenant_id, model, body.clone())
}

pub fn canonical_embeddings_owned(tenant_id: &str, model: &str, body: Value) -> CanonicalRequest {
    let input_modalities = detect_modalities(&body);
    CanonicalRequest {
        request_id: "embed".into(),
        protocol: Protocol::OpenAiEmbeddings,
        task: Task::Embedding,
        model: model.into(),
        stream: false,
        body,
        input_modalities,
        audio_bytes: None,
        tenant_id: tenant_id.into(),
        route_hint: None,
        vault_roundtrip: true,
    }
}

/// Cache policy reads `ctx.body`; `req.body` stays empty so hashing does not clone images.
fn canonical_chat_meta(
    tenant_id: &str,
    model: &str,
    body: &Value,
    stream: bool,
) -> CanonicalRequest {
    CanonicalRequest {
        request_id: "cache".into(),
        protocol: Protocol::OpenAiChat,
        task: Task::Chat,
        model: model.into(),
        stream,
        body: Value::Null,
        input_modalities: detect_modalities(body),
        audio_bytes: None,
        tenant_id: tenant_id.into(),
        route_hint: None,
        vault_roundtrip: true,
    }
}

pub struct Guarded {
    pub body: Value,
    pub action: GuardrailAction,
    pub output: Option<Arc<dyn OutputGuard>>,
}

/// Chat 첨부 10장 × 5 MiB. Nopsy `DEFAULT_LIMITS` 4장은 Aura 앞문에 쓰지 않는다.
const CHAT_IMAGE_LIMITS: MmLimits = MmLimits {
    max_images: 10,
    max_image_bytes: 5 * 1024 * 1024,
    max_pixels: u32::MAX as u64,
};

static MEDIA: OnceLock<MediaPolicy> = OnceLock::new();

fn media_policy() -> &'static MediaPolicy {
    MEDIA.get_or_init(|| MediaPolicy::with_hosts(Vec::<String>::new()))
}

fn block_on<F: std::future::Future>(fut: F) -> F::Output {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => handle.block_on(fut),
        Err(_) => tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio")
            .block_on(fut),
    }
}

fn media_status(err: MediaError) -> (u16, &'static str) {
    match err {
        MediaError::HostNotAllowed(_) => (403, "image_host_not_allowed"),
        MediaError::BlockedAddress(_) => (403, "image_address_blocked"),
        MediaError::TooManyImages { .. } => (400, "too_many_images"),
        MediaError::TooLarge { .. } => (400, "image_too_large"),
        MediaError::TooManyPixels { .. } => (400, "image_resolution_too_large"),
        MediaError::CorruptImage => (400, "invalid_image"),
        MediaError::UnsupportedImageType(_) => (400, "unsupported_image_type"),
        MediaError::InvalidUrl(_) => (400, "invalid_image_url"),
        MediaError::Fetch(_) => (400, "image_fetch_failed"),
        MediaError::UnsupportedAudio(_) => (400, "unsupported_audio"),
    }
}

/// 이미지 SSRF·형식·Chat 한도. 원격 URL은 기본 거부.
pub fn inspect_images(body: &mut Value) -> Result<(), (u16, &'static str)> {
    block_on(validate_images(media_policy(), &CHAT_IMAGE_LIMITS, body))
        .map(|_| ())
        .map_err(media_status)
}

/// 입력을 검사한다. 차단이면 `Err(triggered)`.
pub fn inspect(req: &mut CanonicalRequest) -> Result<Guarded, Vec<&'static str>> {
    let verdict = futures::executor::block_on(guardrail().check_input(req));
    if verdict.action == GuardrailAction::Blocked {
        return Err(verdict.triggered);
    }
    Ok(Guarded {
        body: std::mem::take(&mut req.body),
        action: verdict.action,
        output: verdict.output,
    })
}

pub fn restore_json(guard: &dyn OutputGuard, body: &mut Value) -> GuardrailAction {
    guard_json(guard, body)
}

pub fn restore_delta(filter: &mut dyn TextFilter, delta: &str) -> (String, bool) {
    let chunk = filter.feed(delta);
    (chunk.text, chunk.blocked)
}

pub fn finish_filter(filter: &mut dyn TextFilter) -> (String, bool) {
    let chunk = filter.finish();
    (chunk.text, chunk.blocked)
}

/// Aura 1단: `aura-auto`와 해석된 실제 모델.
pub struct AuraModelRouter {
    pub tiers: HashMap<String, String>,
    pub pin: Option<String>,
}

impl ModelRouter for AuraModelRouter {
    fn resolve(
        &self,
        req: &CanonicalRequest,
        _estimated_input_tokens: u64,
    ) -> Result<Resolution, RouteError> {
        let messages = req
            .body
            .get("messages")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let route = resolve_route(&req.model, messages, self.pin.as_deref(), Some(&self.tiers));
        if let Some(err) = route.error {
            return Err(RouteError::UnknownModel(err));
        }
        Ok(Resolution {
            candidates: vec![spec(&route.model, req.task)],
            route_rule: route.route.as_ref().map(|r| r.tier.clone()),
        })
    }

    fn catalog(&self) -> Vec<ModelSpec> {
        self.tiers.values().map(|m| spec(m, Task::Chat)).collect()
    }
}

/// Aura 2단: 지금 시도하는 공급자 URL만 고른다. Pod 선택은 하지 않는다.
pub struct AuraEndpointRouter {
    pub id: String,
    pub base_url: String,
}

impl EndpointRouter for AuraEndpointRouter {
    fn pick(&self, _model: &ModelSpec, _req: &CanonicalRequest) -> Option<nopsy_common::Picked> {
        Some(nopsy_common::Picked {
            endpoint: Endpoint {
                id: self.id.clone(),
                base_url: self.base_url.clone(),
                pool: "aura".into(),
            },
            guard: None,
            mode: "static",
            prefix_hash: None,
        })
    }
}

pub fn route_chat(
    requested: &str,
    messages: &[Value],
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
) -> RouteResult {
    // Routing reads `messages` only. Cloning the full JSON would copy image attachments.
    let router = AuraModelRouter {
        tiers: tiers.clone(),
        pin: pin.map(str::to_string),
    };
    resolve_route(
        requested,
        messages,
        router.pin.as_deref(),
        Some(&router.tiers),
    )
}

pub fn aura_cache_settings() -> CacheSettings {
    CacheSettings {
        profile: CacheProfile::Aura,
        l1_ttl_secs: crate::DEFAULT_CACHE_TTL_SECS,
        ..CacheSettings::default()
    }
}

pub fn aura_cache_key(tenant_id: &str, model: &str, body: &Value) -> Option<String> {
    aura_cache_key_for(tenant_id, model, body, GuardrailAction::Allow)
}

pub fn aura_cache_key_for(
    tenant_id: &str,
    model: &str,
    body: &Value,
    action: GuardrailAction,
) -> Option<String> {
    let req = canonical_chat_meta(
        tenant_id,
        model,
        body,
        body.get("stream").and_then(Value::as_bool) == Some(true),
    );
    let settings = aura_cache_settings();
    let subject = CacheSubject {
        tenant_id: tenant_id.into(),
        guard_policy_id: None,
        semantic_cache_enabled: false,
    };
    let headers = http::HeaderMap::new();
    match decide(&Ctx {
        settings: &settings,
        subject: &subject,
        headers: &headers,
        req: &req,
        body,
        guardrail: action,
        fallback_hops: 0,
    }) {
        Decision::Eligible(plan) => Some(plan.key),
        Decision::Bypass(_) => None,
    }
}

fn spec(name: &str, task: Task) -> ModelSpec {
    ModelSpec {
        name: name.into(),
        task,
        modalities: vec![nopsy_common::Modality::Text],
        model_impl: None,
        max_model_len: 0,
        sub_block_size: None,
        mm_limits: None,
        pool_endpoint: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonical_chat_keeps_resolved_model_and_tenant() {
        let body = json!({"model":"aura-auto","messages":[{"role":"user","content":"hi"}]});
        let req = canonical_chat("r1", "t1", "gemma", &body, false);
        assert_eq!(req.model, "gemma");
        assert_eq!(req.tenant_id, "t1");
        assert!(req.vault_roundtrip);
        assert_eq!(req.protocol, Protocol::OpenAiChat);
    }

    #[test]
    fn secret_input_is_blocked_before_upstream() {
        let mut req = canonical_chat(
            "r",
            "t",
            "m",
            &json!({"messages":[{"role":"user","content":"AKIAABCDEFGHIJKLMNOP"}]}),
            false,
        );
        assert!(inspect(&mut req).is_err());
    }

    #[test]
    fn pii_is_vaulted_then_restored() {
        let mut req = canonical_chat(
            "r",
            "t",
            "m",
            &json!({"messages":[{"role":"user","content":"메일 a@b.com"}]}),
            false,
        );
        let g = inspect(&mut req).unwrap();
        assert_eq!(g.action, GuardrailAction::Redacted);
        let sent = g.body["messages"][0]["content"].as_str().unwrap();
        assert!(!sent.contains("a@b.com") && sent.contains("[[PII:EMAIL:"));
        let tok = &sent[sent.find("[[").unwrap()..=sent.find("]]").unwrap() + 1];
        let mut resp = json!({"choices":[{"message":{"content": format!("확인: {tok}")}}]});
        restore_json(g.output.as_deref().unwrap(), &mut resp);
        assert_eq!(resp["choices"][0]["message"]["content"], "확인: a@b.com");
    }

    #[test]
    fn aura_model_router_resolves_plain_model() {
        let router = AuraModelRouter {
            tiers: HashMap::new(),
            pin: None,
        };
        let req = canonical_chat("r", "t", "gemma", &json!({"messages":[]}), false);
        let res = router.resolve(&req, 0).unwrap();
        assert_eq!(res.candidates[0].name, "gemma");
    }

    #[test]
    fn aura_cache_profile_keeps_omitted_temperature_and_images() {
        assert_eq!(aura_cache_settings().profile, CacheProfile::Aura);
        let plain = json!({"model":"m","messages":[{"role":"user","content":"hi"}]});
        assert!(aura_cache_key("t", "m", &plain).is_some());
        let image = json!({"model":"m","messages":[{"role":"user","content":[
            {"type":"text","text":"see"},
            {"type":"image_url","image_url":{"url": PNG_1X1}}
        ]}]});
        assert!(
            aura_cache_key("t", "m", &image).is_some(),
            "aura profile caches image requests as exact-match"
        );
    }

    #[test]
    fn aura_model_router_resolves_aura_auto() {
        let mut tiers = HashMap::new();
        tiers.insert("simple".into(), "model-cheap".into());
        tiers.insert("medium".into(), "model-mid".into());
        tiers.insert("complex".into(), "model-strong".into());
        let router = AuraModelRouter { tiers, pin: None };
        let req = canonical_chat(
            "r",
            "t",
            "aura-auto",
            &json!({"messages":[{"role":"user","content":"hi"}]}),
            false,
        );
        let res = router.resolve(&req, 0).unwrap();
        assert_eq!(res.candidates[0].name, "model-cheap");
        assert_eq!(res.route_rule.as_deref(), Some("simple"));
    }

    #[test]
    fn aura_endpoint_router_returns_current_url_only() {
        let router = AuraEndpointRouter {
            id: "nopsy".into(),
            base_url: "http://nopsy/v1".into(),
        };
        let req = canonical_chat("r", "t", "gemma", &json!({}), false);
        let picked = router.pick(&spec("gemma", Task::Chat), &req).unwrap();
        assert_eq!(picked.endpoint.base_url, "http://nopsy/v1");
    }

    #[test]
    fn guardrail_without_ml_config_starts() {
        assert!(build_guardrail("{}").is_ok());
    }

    #[test]
    fn guardrail_ml_missing_files_fail_closed() {
        let raw = r#"{"guardrail_ml":{"onnxruntime_lib":"/nope/libonnxruntime.so","model_path":"/nope/m.onnx","tokenizer_path":"/nope/t.json"}}"#;
        assert!(build_guardrail(raw).is_err());
    }

    #[test]
    fn allowed_image_hosts_default_empty_and_lowercased() {
        assert!(image_hosts("{}").is_empty());
        assert!(image_hosts("").is_empty());
        assert_eq!(
            image_hosts(r#"{"allowed_image_hosts":["Img.Corp.Example","cdn.example"]}"#),
            vec!["img.corp.example".to_string(), "cdn.example".to_string()]
        );
    }

    const PNG_1X1: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    fn image_body(url: &str) -> Value {
        json!({"model":"m","messages":[{"role":"user","content":[
            {"type":"text","text":"see"},
            {"type":"image_url","image_url":{"url": url}}
        ]}]})
    }

    #[test]
    fn remote_image_url_is_blocked_before_upstream() {
        let mut body = image_body("http://169.254.169.254/latest/meta-data/");
        let err = inspect_images(&mut body).unwrap_err();
        assert_eq!(err, (403, "image_host_not_allowed"));
    }

    #[test]
    fn inline_png_passes_image_validation() {
        let mut body = image_body(PNG_1X1);
        inspect_images(&mut body).unwrap();
    }

    #[test]
    fn chat_attachments_allow_ten_inline_images() {
        let parts: Vec<Value> = (0..10)
            .map(|_| json!({"type":"image_url","image_url":{"url": PNG_1X1}}))
            .collect();
        let mut body = json!({"model":"m","messages":[{"role":"user","content": parts}]});
        inspect_images(&mut body).unwrap();
        let too_many: Vec<Value> = (0..11)
            .map(|_| json!({"type":"image_url","image_url":{"url": PNG_1X1}}))
            .collect();
        let mut body = json!({"model":"m","messages":[{"role":"user","content": too_many}]});
        assert_eq!(
            inspect_images(&mut body).unwrap_err(),
            (400, "too_many_images")
        );
    }

    #[test]
    fn chat_remote_image_url_is_403_and_skips_provider() {
        let providers: Vec<Box<dyn crate::ChatProvider>> =
            vec![Box::new(crate::StubProvider::ok("s", "ok"))];
        let billing = crate::BillingStore::default();
        let body = image_body("https://example.com/a.png");
        let out = crate::chat_completions(
            "t",
            &body,
            None,
            &HashMap::new(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
        );
        assert_eq!(out.status, 403);
        assert_eq!(out.body["error"], "image_host_not_allowed");
    }

    #[test]
    fn chat_ten_inline_images_pass_front_door() {
        let providers: Vec<Box<dyn crate::ChatProvider>> =
            vec![Box::new(crate::StubProvider::ok("s", "ok"))];
        let billing = crate::BillingStore::default();
        let parts: Vec<Value> = (0..10)
            .map(|_| json!({"type":"image_url","image_url":{"url": PNG_1X1}}))
            .collect();
        let body = json!({"model":"m","messages":[{"role":"user","content": parts}]});
        let out = crate::chat_completions(
            "t",
            &body,
            None,
            &HashMap::new(),
            &providers,
            &billing,
            None,
            None,
            None,
            None,
        );
        assert_eq!(out.status, 200, "{}", out.body);
    }

    #[test]
    fn chat_image_over_five_mib_is_rejected() {
        let payload = "A".repeat(((5 * 1024 * 1024 + 64) / 3) * 4);
        let mut body = image_body(&format!("data:image/png;base64,{payload}"));
        assert_eq!(
            inspect_images(&mut body).unwrap_err(),
            (400, "image_too_large")
        );
    }
}
