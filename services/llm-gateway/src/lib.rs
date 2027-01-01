//! LLM Gateway core — aura-auto router + ordered Fallback + billing stub (Phase 2B).
//! `client.js` / `client.py` remain the Function egress clients (non-goals for Rust).

mod budget;
mod cache;
mod embeddings;
pub mod hop;
mod nopsy_pipe;
mod providers;
mod request;
mod router;
mod stream;
pub mod telemetry;

pub use budget::{
    budget_book_from_providers_json, parse_budget_duration, policy_from_json, BudgetPolicy,
    TenantBudgetBook,
};
pub use cache::{cache_marker, exact_match_cache_key, ResponseCache, DEFAULT_CACHE_TTL_SECS};
pub use embeddings::{
    embedding_provider_from_json, embeddings, EmbeddingBackend, EmbeddingProvider,
    MAX_EMBEDDING_INPUTS,
};
pub use hop::{nopsy_models, NopsyHopProvider, NopsyKeyBook};
pub use nopsy_pipe::{
    canonical_chat, canonical_chat_owned, canonical_embeddings, canonical_embeddings_owned,
    init_guardrail,
};
pub use providers::{
    load_providers_file, load_providers_json, OpenAiCompatProvider, ProviderCatalog,
};
pub use request::{
    chat_max_bytes, BodyReader, Request, MAX_CHAT_BYTES, MAX_EMBEDDINGS_BYTES, MAX_HOP_CHAT_BYTES,
};
pub use router::*;
pub use stream::StreamAccumulator;

use nopsy_common::EndpointRouter;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(test)]
mod hop_tests;
#[cfg(test)]
mod parity_tests;
#[cfg(test)]
mod stream_tests;

pub const DEFAULT_RATE_PER_SEC: f64 = 20.0;
pub const DEFAULT_BURST: f64 = 40.0;
/// Consecutive provider faults before its circuit opens, and how long it stays open.
pub const DEFAULT_CIRCUIT_FAILURES: u32 = 5;
pub const DEFAULT_CIRCUIT_COOLDOWN_MS: u64 = 30_000;

/// `ProviderOutcome::Err` code: the provider refused this request but is itself healthy.
pub const PROVIDER_REJECTED: &str = "provider_rejected";
/// The caller hung up during a stream. Says nothing about the provider: no fallback, no circuit failure.
pub const CALLER_GONE: &str = "caller_gone";

#[derive(Debug, Clone)]
pub struct ProviderResponse {
    pub id: String,
    pub model: String,
    pub content: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub provider: String,
    /// OpenAI-style `message.tool_calls` when the provider returns them.
    pub tool_calls: Option<Value>,
    pub finish_reason: String,
}

impl ProviderResponse {
    pub fn text(id: &str, model: &str, content: &str, provider: &str) -> Self {
        Self {
            id: id.into(),
            model: model.into(),
            content: content.into(),
            prompt_tokens: 0,
            completion_tokens: 0,
            provider: provider.into(),
            tool_calls: None,
            finish_reason: "stop".into(),
        }
    }
}

#[derive(Debug, Clone)]
pub enum ProviderOutcome {
    Ok(ProviderResponse),
    Err { code: String, message: String },
}

pub trait ChatProvider: Send + Sync {
    fn id(&self) -> &str;
    fn base_url(&self) -> Option<&str> {
        None
    }
    /// `extras` may carry `tools`, `max_tokens`, `tool_choice` from the client body.
    fn complete(&self, model: &str, messages: &[Value], extras: &Value) -> ProviderOutcome;
    fn complete_tenant(
        &self,
        _tenant_id: &str,
        model: &str,
        messages: &[Value],
        extras: &Value,
    ) -> ProviderOutcome {
        self.complete(model, messages, extras)
    }
    /// `stream: true`: pass content pieces to `on_delta` as they arrive, then return the whole
    /// response. Default: one `complete` call, its content as a single delta.
    /// `gone`: nobody waits for the answer any more, end with [`CALLER_GONE`].
    fn complete_stream(
        &self,
        model: &str,
        messages: &[Value],
        extras: &Value,
        on_delta: &mut dyn FnMut(&str),
        _gone: &dyn Fn() -> bool,
    ) -> ProviderOutcome {
        let out = self.complete(model, messages, extras);
        if let ProviderOutcome::Ok(r) = &out {
            if !r.content.is_empty() {
                on_delta(&r.content);
            }
        }
        out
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
        let _ = tenant_id;
        self.complete_stream(model, messages, extras, on_delta, gone)
    }
}

pub struct StubProvider {
    pub id: String,
    pub fail: bool,
    pub content: String,
}

impl StubProvider {
    pub fn ok(id: &str, content: &str) -> Self {
        Self {
            id: id.into(),
            fail: false,
            content: content.into(),
        }
    }

    pub fn fail(id: &str) -> Self {
        Self {
            id: id.into(),
            fail: true,
            content: String::new(),
        }
    }
}

impl ChatProvider for StubProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn complete(&self, model: &str, _messages: &[Value], _extras: &Value) -> ProviderOutcome {
        if self.fail {
            return ProviderOutcome::Err {
                code: "provider_error".into(),
                message: "upstream_down".into(),
            };
        }
        ProviderOutcome::Ok(ProviderResponse {
            id: format!("stub-{}", self.id),
            model: model.to_string(),
            content: self.content.clone(),
            prompt_tokens: 10,
            completion_tokens: 20,
            provider: self.id.clone(),
            tool_calls: None,
            finish_reason: "stop".into(),
        })
    }
}

pub struct FnProvider {
    pub id: String,
    #[allow(clippy::type_complexity)]
    pub f: Box<dyn Fn(&str, &[Value], &Value) -> ProviderOutcome + Send + Sync>,
}

impl ChatProvider for FnProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn complete(&self, model: &str, messages: &[Value], extras: &Value) -> ProviderOutcome {
        (self.f)(model, messages, extras)
    }
}

#[derive(Debug, Clone)]
pub struct UsageEntry {
    pub tenant_id: String,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cost_usd: f64,
    pub provider: String,
    pub fallback_used: bool,
    pub route_tier: Option<String>,
    /// Epoch ms — same axis as hard-budget window (`budget_duration`).
    pub recorded_at_ms: u64,
}

#[derive(Default)]
pub struct BillingStore {
    entries: Mutex<Vec<UsageEntry>>,
}

fn wall_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl BillingStore {
    pub fn record(&self, entry: UsageEntry) {
        self.entries.lock().unwrap().push(entry);
    }

    /// Sum `cost_usd` for tenant entries with `recorded_at_ms >= from_ms` (budget SoR).
    pub fn cost_usd_since(&self, tenant: &str, from_ms: u64) -> f64 {
        let entries = self.entries.lock().unwrap();
        entries
            .iter()
            .filter(|e| e.tenant_id == tenant && e.recorded_at_ms >= from_ms)
            .map(|e| e.cost_usd)
            .sum()
    }

    pub fn usage(&self, tenant: &str) -> Value {
        let entries = self.entries.lock().unwrap();
        let mine: Vec<&UsageEntry> = entries.iter().filter(|e| e.tenant_id == tenant).collect();
        let prompt: u64 = mine.iter().map(|e| e.prompt_tokens).sum();
        let completion: u64 = mine.iter().map(|e| e.completion_tokens).sum();
        let cost: f64 = mine.iter().map(|e| e.cost_usd).sum();
        json!({
            "tenant_id": tenant,
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "cost_usd": cost,
            "entries": mine.iter().map(|e| json!({
                "tenant_id": e.tenant_id,
                "prompt_tokens": e.prompt_tokens,
                "completion_tokens": e.completion_tokens,
                "cost_usd": e.cost_usd,
                "provider": e.provider,
                "fallback_used": e.fallback_used,
                "route_tier": e.route_tier,
                "recorded_at_ms": e.recorded_at_ms,
            })).collect::<Vec<_>>(),
        })
    }
}

struct TokenBucket {
    tokens: f64,
    updated_at_ms: u64,
}

pub struct LlmRateLimiter {
    rate_per_sec: f64,
    burst: f64,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    state: Mutex<HashMap<String, TokenBucket>>,
}

impl LlmRateLimiter {
    pub fn new(rate_per_sec: f64, burst: f64, now_ms: Arc<dyn Fn() -> u64 + Send + Sync>) -> Self {
        Self {
            rate_per_sec,
            burst,
            now_ms,
            state: Mutex::new(HashMap::new()),
        }
    }

    pub fn try_acquire(&self, tenant_id: &str) -> bool {
        let now = (self.now_ms)();
        let mut map = self.state.lock().unwrap();
        let bucket = map.entry(tenant_id.to_string()).or_insert(TokenBucket {
            tokens: self.burst,
            updated_at_ms: now,
        });
        let elapsed = now.saturating_sub(bucket.updated_at_ms) as f64;
        bucket.tokens = (bucket.tokens + (self.rate_per_sec * elapsed) / 1000.0).min(self.burst);
        bucket.updated_at_ms = now;
        if bucket.tokens < 1.0 {
            return false;
        }
        bucket.tokens -= 1.0;
        true
    }
}

#[derive(Debug, Clone)]
struct CircuitState {
    failures: u32,
    open_until_ms: u64,
}

/// Per-provider circuit breaker (JS `createCircuitBreaker` parity).
pub struct CircuitBreaker {
    failure_threshold: u32,
    cooldown_ms: u64,
    now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    state: Mutex<HashMap<String, CircuitState>>,
}

impl CircuitBreaker {
    pub fn new(
        failure_threshold: u32,
        cooldown_ms: u64,
        now_ms: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        Self {
            failure_threshold: failure_threshold.max(1),
            cooldown_ms,
            now_ms,
            state: Mutex::new(HashMap::new()),
        }
    }

    pub fn allow(&self, name: &str) -> bool {
        let now = (self.now_ms)();
        let map = self.state.lock().unwrap();
        !matches!(
            map.get(name),
            Some(s) if s.open_until_ms > 0 && now < s.open_until_ms
        )
    }

    pub fn record_success(&self, name: &str) {
        let mut map = self.state.lock().unwrap();
        map.insert(
            name.to_string(),
            CircuitState {
                failures: 0,
                open_until_ms: 0,
            },
        );
    }

    pub fn record_failure(&self, name: &str) {
        let now = (self.now_ms)();
        let mut map = self.state.lock().unwrap();
        let prev = map.get(name).cloned().unwrap_or(CircuitState {
            failures: 0,
            open_until_ms: 0,
        });
        let failures = prev.failures.saturating_add(1);
        let open_until_ms = if failures >= self.failure_threshold {
            now.saturating_add(self.cooldown_ms)
        } else {
            0
        };
        map.insert(
            name.to_string(),
            CircuitState {
                failures,
                open_until_ms,
            },
        );
    }
}

#[derive(Debug)]
pub struct ChatResult {
    pub status: u16,
    pub body: Value,
}

/// About four characters of text per token; images are not counted.
fn estimate_prompt_tokens(messages: &[Value]) -> u64 {
    let chars = |v: &Value| v.as_str().map_or(0, |s| s.chars().count() as u64);
    let total: u64 = messages
        .iter()
        .map(|m| match &m["content"] {
            Value::Array(parts) => parts.iter().map(|p| chars(&p["text"])).sum(),
            text => chars(text),
        })
        .sum();
    total.div_ceil(4)
}

fn estimate_cost(prompt: u64, completion: u64) -> f64 {
    (prompt as f64 * 0.00001) + (completion as f64 * 0.00003)
}

/// Ordered Fallback over providers; first success wins. Live HTTP providers = canary.
/// Optional `cache`: exact-match hit skips upstream + billing re-record (`aura.cache` marker).
/// Optional `budget`: hard $ cap on the same `BillingStore` SoR; exceeded → 402 before provider.
#[allow(clippy::too_many_arguments)]
pub fn chat_completions(
    tenant_id: &str,
    body: &Value,
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
    providers: &[Box<dyn ChatProvider>],
    billing: &BillingStore,
    rate_limiter: Option<&LlmRateLimiter>,
    circuit: Option<&CircuitBreaker>,
    cache: Option<&ResponseCache>,
    budget: Option<&TenantBudgetBook>,
) -> ChatResult {
    let mut body = body.clone();
    chat_completions_inner(
        tenant_id,
        &mut body,
        pin,
        tiers,
        providers,
        billing,
        rate_limiter,
        circuit,
        cache,
        budget,
        None,
        &|| false,
    )
}

/// Same as [`chat_completions`], mutating `body` in place so large image JSON is not cloned.
#[allow(clippy::too_many_arguments)]
pub fn chat_completions_in_place(
    tenant_id: &str,
    body: &mut Value,
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
    providers: &[Box<dyn ChatProvider>],
    billing: &BillingStore,
    rate_limiter: Option<&LlmRateLimiter>,
    circuit: Option<&CircuitBreaker>,
    cache: Option<&ResponseCache>,
    budget: Option<&TenantBudgetBook>,
) -> ChatResult {
    chat_completions_inner(
        tenant_id,
        body,
        pin,
        tiers,
        providers,
        billing,
        rate_limiter,
        circuit,
        cache,
        budget,
        None,
        &|| false,
    )
}

/// `stream: true`: same checks, routing, cache, budget and billing as [`chat_completions`];
/// content pieces go to `on_delta` as the provider sends them. Fallback to the next provider
/// only while nothing was sent: after the first delta a failure ends the call
/// (`stream_interrupted`) so one answer never mixes two providers. A cache hit sends no delta
/// (the caller returns the final body as plain JSON).
#[allow(clippy::too_many_arguments)]
pub fn chat_completions_stream(
    tenant_id: &str,
    body: &Value,
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
    providers: &[Box<dyn ChatProvider>],
    billing: &BillingStore,
    rate_limiter: Option<&LlmRateLimiter>,
    circuit: Option<&CircuitBreaker>,
    cache: Option<&ResponseCache>,
    budget: Option<&TenantBudgetBook>,
    on_delta: &mut dyn FnMut(&str),
    gone: &dyn Fn() -> bool,
) -> ChatResult {
    let mut body = body.clone();
    chat_completions_inner(
        tenant_id,
        &mut body,
        pin,
        tiers,
        providers,
        billing,
        rate_limiter,
        circuit,
        cache,
        budget,
        Some(on_delta),
        gone,
    )
}

/// Same as [`chat_completions_stream`], mutating `body` in place.
#[allow(clippy::too_many_arguments)]
pub fn chat_completions_stream_in_place(
    tenant_id: &str,
    body: &mut Value,
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
    providers: &[Box<dyn ChatProvider>],
    billing: &BillingStore,
    rate_limiter: Option<&LlmRateLimiter>,
    circuit: Option<&CircuitBreaker>,
    cache: Option<&ResponseCache>,
    budget: Option<&TenantBudgetBook>,
    on_delta: &mut dyn FnMut(&str),
    gone: &dyn Fn() -> bool,
) -> ChatResult {
    chat_completions_inner(
        tenant_id,
        body,
        pin,
        tiers,
        providers,
        billing,
        rate_limiter,
        circuit,
        cache,
        budget,
        Some(on_delta),
        gone,
    )
}

#[allow(clippy::too_many_arguments)]
fn chat_completions_inner(
    tenant_id: &str,
    body: &mut Value,
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
    providers: &[Box<dyn ChatProvider>],
    billing: &BillingStore,
    rate_limiter: Option<&LlmRateLimiter>,
    circuit: Option<&CircuitBreaker>,
    cache: Option<&ResponseCache>,
    budget: Option<&TenantBudgetBook>,
    mut on_delta: Option<&mut dyn FnMut(&str)>,
    gone: &dyn Fn() -> bool,
) -> ChatResult {
    if tenant_id.is_empty() {
        return ChatResult {
            status: 400,
            body: json!({"error":"tenant_id_required"}),
        };
    }
    if !matches!(body.get("messages"), Some(Value::Array(_))) {
        return ChatResult {
            status: 400,
            body: json!({"error":"messages_required"}),
        };
    }
    if let Some(rl) = rate_limiter {
        if !rl.try_acquire(tenant_id) {
            return ChatResult {
                status: 429,
                body: json!({"error":"rate_limited"}),
            };
        }
    }

    let requested = body
        .get("model")
        .and_then(|v| v.as_str())
        .unwrap_or("aura-default")
        .to_string();
    let route = {
        let messages = body["messages"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        nopsy_pipe::route_chat(&requested, messages, pin, tiers)
    };
    if let Some(err) = &route.error {
        return ChatResult {
            status: 503,
            body: json!({"error": err}),
        };
    }

    if providers.is_empty() {
        return ChatResult {
            status: 503,
            body: json!({"error":"no_providers"}),
        };
    }

    let model = if route.routed {
        route.model.clone()
    } else {
        requested.clone()
    };

    let stream = on_delta.is_some();
    // Mutate in place: a second copy of image JSON blows the 512 MiB pod limit.
    body["model"] = json!(model.clone());
    if let Err((status, code)) = nopsy_pipe::inspect_images(body) {
        return ChatResult {
            status,
            body: json!({"error": code}),
        };
    }
    let mut canon =
        nopsy_pipe::canonical_chat_owned("chat", tenant_id, &model, std::mem::take(body), stream);
    let guarded = match nopsy_pipe::inspect(&mut canon) {
        Ok(g) => g,
        Err(_) => {
            return ChatResult {
                status: 400,
                body: json!({"error":"guardrail_blocked"}),
            };
        }
    };
    *body = guarded.body;
    let messages = match body.get("messages") {
        Some(Value::Array(a)) => a.as_slice(),
        _ => &[],
    };

    let cache_key = exact_match_cache_key(tenant_id, &model, messages, body);
    let cache_ok = cache::cache_eligible(tenant_id, &model, body, guarded.action);
    if cache_ok {
        if let Some(store) = cache {
            if let Some(mut hit_body) = store.get(&cache_key) {
                if let Some(aura) = hit_body.get_mut("aura") {
                    aura["cache"] = cache_marker(true, &cache_key);
                } else {
                    hit_body["aura"] = json!({ "cache": cache_marker(true, &cache_key) });
                }
                return ChatResult {
                    status: 200,
                    body: hit_body,
                };
            }
        }
    }

    // Hard $ budget: after cache miss, before any provider call (rate_limited stays 429).
    if let Some(book) = budget {
        if let Some(ex) = book.check_exceeded(tenant_id, billing) {
            return ChatResult {
                status: 402,
                body: json!({
                    "error": "budget_exceeded",
                    "cost_usd": ex.cost_usd,
                    "max_budget": ex.max_budget,
                    "budget_duration": ex.budget_duration,
                }),
            };
        }
    }

    let mut attempts = Vec::new();
    let mut last_err: Option<(String, String)> = None;

    for (i, p) in providers.iter().enumerate() {
        let pid = p.id().to_string();
        if let Some(cb) = circuit {
            if !cb.allow(&pid) {
                attempts.push(json!({
                    "provider": pid,
                    "ok": false,
                    "error": "circuit_open",
                }));
                last_err = Some(("circuit_open".into(), "circuit_open".into()));
                continue;
            }
        }
        let mut deltas = 0;
        if let (Some(url), Some(_)) = (p.base_url(), guarded.output.as_ref()) {
            let _picked = nopsy_pipe::AuraEndpointRouter {
                id: pid.clone(),
                base_url: url.to_string(),
            }
            .pick(
                &nopsy_common::ModelSpec {
                    name: model.clone(),
                    task: nopsy_common::Task::Chat,
                    modalities: vec![nopsy_common::Modality::Text],
                    model_impl: None,
                    max_model_len: 0,
                    sub_block_size: None,
                    mm_limits: None,
                    pool_endpoint: None,
                },
                &canon,
            );
        }
        let mut stream_filter = guarded.output.as_ref().map(|g| g.text_filter());
        let outcome = match on_delta.as_mut() {
            Some(f) => p.complete_stream_tenant(
                tenant_id,
                &model,
                messages,
                body,
                &mut |d: &str| {
                    deltas += 1;
                    if let Some(filter) = stream_filter.as_mut() {
                        let (text, blocked) = nopsy_pipe::restore_delta(filter.as_mut(), d);
                        if blocked {
                            return;
                        }
                        if !text.is_empty() {
                            f(&text);
                        }
                    } else {
                        f(d);
                    }
                },
                gone,
            ),
            None => p.complete_tenant(tenant_id, &model, messages, body),
        };
        if let (Some(f), Some(filter)) = (on_delta.as_mut(), stream_filter.as_mut()) {
            let (text, blocked) = nopsy_pipe::finish_filter(filter.as_mut());
            if blocked {
                return ChatResult {
                    status: 400,
                    body: json!({"error":"guardrail_blocked"}),
                };
            }
            if !text.is_empty() {
                f(&text);
            }
        }
        match outcome {
            ProviderOutcome::Ok(resp) => {
                if let Some(cb) = circuit {
                    cb.record_success(&pid);
                }
                let fallback_used = i > 0;
                attempts.push(json!({
                    "provider": p.id(),
                    "model": resp.model,
                    "ok": true,
                }));
                let cost = estimate_cost(resp.prompt_tokens, resp.completion_tokens);
                let recorded_at_ms = budget.map(|b| b.now_ms()).unwrap_or_else(wall_now_ms);
                billing.record(UsageEntry {
                    tenant_id: tenant_id.into(),
                    prompt_tokens: resp.prompt_tokens,
                    completion_tokens: resp.completion_tokens,
                    cost_usd: cost,
                    provider: resp.provider.clone(),
                    fallback_used,
                    route_tier: route.route.as_ref().map(|r| r.tier.clone()),
                    recorded_at_ms,
                });
                let mut message = json!({
                    "role": "assistant",
                    "content": resp.content,
                });
                if let Some(tc) = &resp.tool_calls {
                    message["tool_calls"] = tc.clone();
                }
                let finish = if resp.finish_reason.is_empty() {
                    if resp.tool_calls.is_some() {
                        "tool_calls"
                    } else {
                        "stop"
                    }
                } else {
                    resp.finish_reason.as_str()
                };
                let mut out = json!({
                    "id": resp.id,
                    "object": "chat.completion",
                    "model": if route.routed { model.clone() } else { resp.model.clone() },
                    "choices": [{
                        "index": 0,
                        "message": message,
                        "finish_reason": finish
                    }],
                    "usage": {
                        "prompt_tokens": resp.prompt_tokens,
                        "completion_tokens": resp.completion_tokens,
                        "total_tokens": resp.prompt_tokens + resp.completion_tokens
                    },
                    "aura": {
                        "fallback_used": fallback_used,
                        "provider": resp.provider,
                        "model_served": resp.model,
                        "model_requested": requested,
                        "attempts": attempts,
                        "cache": cache_marker(false, &cache_key),
                    }
                });
                if let Some(r) = &route.route {
                    out["aura"]["route"] = json!({
                        "tier": r.tier,
                        "reason": r.reason,
                        "model_selected": r.model_selected,
                        "pin": r.pin,
                    });
                }
                if let Some((request_id, resolved_model, backend_pool)) =
                    providers::take_nopsy_headers()
                {
                    out["aura"]["nopsy"] = json!({
                        "request_id": request_id,
                        "resolved_model": resolved_model,
                        "backend_pool": backend_pool,
                    });
                }
                if let Some(guard) = guarded.output.as_deref() {
                    if nopsy_pipe::restore_json(guard, &mut out)
                        == nopsy_common::GuardrailAction::Blocked
                    {
                        return ChatResult {
                            status: 400,
                            body: json!({"error":"guardrail_blocked"}),
                        };
                    }
                }
                // Asking again may give the whole answer. Redacted 요청은 캐시하지 않는다.
                if cache_ok {
                    if let Some(store) = cache.filter(|_| finish != "length") {
                        store.put(&cache_key, out.clone());
                    }
                }
                return ChatResult {
                    status: 200,
                    body: out,
                };
            }
            ProviderOutcome::Err { code, .. } if code == CALLER_GONE => {
                // The provider sends its token counts last, so these are estimates: about one token
                // per delta. Uncounted, hanging up early would get around the budget.
                let (prompt_tokens, completion_tokens) = (estimate_prompt_tokens(messages), deltas);
                billing.record(UsageEntry {
                    tenant_id: tenant_id.into(),
                    prompt_tokens,
                    completion_tokens,
                    cost_usd: estimate_cost(prompt_tokens, completion_tokens),
                    provider: pid,
                    fallback_used: i > 0,
                    route_tier: route.route.as_ref().map(|r| r.tier.clone()),
                    recorded_at_ms: budget.map(|b| b.now_ms()).unwrap_or_else(wall_now_ms),
                });
                return ChatResult {
                    status: 499,
                    body: json!({ "error": CALLER_GONE }),
                };
            }
            ProviderOutcome::Err { code, message } => {
                // Not the message: providers quote the request in it.
                tracing::warn!(provider = pid, error = code, "provider failed");
                if let Some(cb) =
                    circuit.filter(|_| code != PROVIDER_REJECTED && code != hop::KEY_MISSING)
                {
                    cb.record_failure(&pid);
                }
                attempts.push(json!({
                    "provider": p.id(),
                    "ok": false,
                    "error": code,
                    "message": message,
                }));
                if deltas > 0 {
                    // Part of this provider's answer already went out: no fallback.
                    return ChatResult {
                        status: 502,
                        body: json!({
                            "error": "stream_interrupted",
                            "aura": { "attempts": attempts, "fallback_used": i > 0 }
                        }),
                    };
                }
                if let Some(status) = hop::hop_status(&code, &message) {
                    return ChatResult {
                        status,
                        body: json!({
                            "error": if code == hop::KEY_MISSING {
                                hop::KEY_MISSING
                            } else if code == hop::VIRTUAL_MODEL {
                                hop::VIRTUAL_MODEL
                            } else {
                                PROVIDER_REJECTED
                            },
                            "aura": { "attempts": attempts, "fallback_used": i > 0 }
                        }),
                    };
                }
                last_err = Some((code, message));
            }
        }
    }

    let _ = last_err;
    if attempts.len() == 1
        && attempts[0].get("error").and_then(|v| v.as_str()) == Some("circuit_open")
    {
        return ChatResult {
            status: 503,
            body: json!({"error":"circuit_open","aura":{"attempts": attempts}}),
        };
    }
    ChatResult {
        status: 502,
        body: json!({
            "error": "all_providers_failed",
            "aura": { "attempts": attempts, "fallback_used": attempts.len() > 1 }
        }),
    }
}

/// Convenience for single-stub Deployment smoke (main.rs).
pub fn chat_completions_stub(
    tenant_id: &str,
    body: &Value,
    pin: Option<&str>,
    tiers: &HashMap<String, String>,
    providers: &[crate::Provider],
    billing: &BillingStore,
) -> ChatResult {
    let boxed: Vec<Box<dyn ChatProvider>> = providers
        .iter()
        .map(|p| {
            Box::new(StubProvider {
                id: p.id.clone(),
                fail: false,
                content: "stub".into(),
            }) as Box<dyn ChatProvider>
        })
        .collect();
    chat_completions(
        tenant_id, body, pin, tiers, &boxed, billing, None, None, None, None,
    )
}

/// Legacy metadata used by main/Dockerfile smoke path.
#[derive(Debug, Clone)]
pub struct Provider {
    pub id: String,
    pub model: String,
    pub kind: String,
}
