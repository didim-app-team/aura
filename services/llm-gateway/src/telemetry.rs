//! LLM spans (single LLM instrumentation point · deploy/docs/agent-observability-phoenix.md §2–§3.2).
//! Request headers → context; response body + timing + latest engine snapshot → one `SpanRecord`,
//! exported over NATS Core by `aura_otel::trace::Exporter`. `/metrics` is never called on the
//! request path: a background poller keeps the latest values per provider.

use aura_otel::trace::{SpanRecord, Traceparent};
use opentelemetry_proto::tonic::trace::v1::span::SpanKind;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

pub const HDR_TRACEPARENT: &str = "traceparent";
pub const HDR_SESSION: &str = "x-aura-session-id";
pub const HDR_RUN: &str = "x-aura-run-id";
pub const HDR_TENANT: &str = "x-aura-tenant-id";
pub const HDR_CAPTURE: &str = "x-aura-capture-content";

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RequestCtx {
    pub tenant: String,
    pub session: Option<String>,
    pub run: Option<String>,
    pub parent: Option<Traceparent>,
    pub capture_content: bool,
}

impl RequestCtx {
    pub fn from_headers(h: &axum::http::HeaderMap) -> Self {
        let get = |k: &str| {
            h.get(k)
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        Self {
            tenant: get(HDR_TENANT).unwrap_or("").into(),
            session: get(HDR_SESSION).map(String::from),
            run: get(HDR_RUN).map(String::from),
            parent: get(HDR_TRACEPARENT).and_then(Traceparent::parse),
            capture_content: matches!(get(HDR_CAPTURE), Some("1" | "true")),
        }
    }
}

/// Stream timing: request start, first and last content piece.
#[derive(Debug, Clone, Copy)]
pub struct Timing {
    pub start: Instant,
    pub first: Option<Instant>,
    pub last: Option<Instant>,
    pub end: Instant,
}

impl Timing {
    pub fn new() -> Self {
        let now = Instant::now();
        Self {
            start: now,
            first: None,
            last: None,
            end: now,
        }
    }

    pub fn delta(&mut self) {
        let now = Instant::now();
        self.first.get_or_insert(now);
        self.last = Some(now);
    }

    /// (ttft_ms, tpot_ms). Non-stream: ttft = whole latency, no tpot (§3.2).
    pub fn ttft_tpot(&self, completion_tokens: u64) -> (f64, Option<f64>) {
        let ms = |d: Duration| (d.as_secs_f64() * 1000.0 * 1000.0).round() / 1000.0;
        match (self.first, self.last) {
            (Some(f), Some(l)) => {
                let tpot =
                    (completion_tokens > 1).then(|| ms(l - f) / (completion_tokens - 1) as f64);
                (
                    ms(f - self.start),
                    tpot.map(|v| (v * 1000.0).round() / 1000.0),
                )
            }
            _ => (ms(self.end - self.start), None),
        }
    }
}

impl Default for Timing {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct EngineSnapshot {
    pub kind: String,
    pub kv_cache_usage_ratio: Option<f64>,
    pub queue_waiting: Option<f64>,
}

/// The span for one chat call. `status` is the HTTP status the client got.
pub fn llm_span(
    ctx: &RequestCtx,
    request: &Value,
    status: u16,
    body: &Value,
    timing: &Timing,
    engine: Option<&EngineSnapshot>,
) -> SpanRecord {
    let mut s = SpanRecord::start(
        "llm.chat_completions",
        ctx.parent.as_ref(),
        SpanKind::Client,
    );
    let start_ns = s
        .start_ns
        .saturating_sub((timing.end - timing.start).as_nanos() as u64);
    s.start_ns = start_ns;
    s.set("aura.tenant_id", ctx.tenant.as_str())
        .set("openinference.span.kind", "LLM");
    if let Some(v) = &ctx.session {
        s.set("aura.session_id", v.as_str())
            .set("session.id", v.as_str());
    }
    if let Some(v) = &ctx.run {
        s.set("aura.run_id", v.as_str());
    }
    let aura = &body["aura"];
    let model = body["model"]
        .as_str()
        .or(aura["model_served"].as_str())
        .or(request["model"].as_str());
    if let Some(m) = model {
        s.set("llm.model_name", m);
    }
    if let Some(p) = aura["provider"].as_str() {
        s.set("llm.provider", p);
    }
    if let Some(tier) = aura["route"]["tier"].as_str() {
        s.set("aura.llm.route", tier);
    }
    if let Some(f) = aura["fallback_used"].as_bool() {
        s.set("aura.llm.fallback_used", f);
    }
    let cache_hit = aura["cache"]["hit"].as_bool().unwrap_or(false);
    s.set("aura.llm.cache_hit", cache_hit);
    if let Some(id) = aura["nopsy"]["request_id"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        s.set("aura.nopsy.request_id", id);
    }
    if let Some(m) = aura["nopsy"]["resolved_model"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        s.set("aura.nopsy.resolved_model", m);
    }
    if let Some(p) = aura["nopsy"]["backend_pool"]
        .as_str()
        .filter(|s| !s.is_empty())
    {
        s.set("aura.nopsy.backend_pool", p);
    }
    let usage = &body["usage"];
    let completion = usage["completion_tokens"].as_u64().unwrap_or(0);
    if status == 200 && !cache_hit {
        for (k, src) in [
            ("llm.token_count.prompt", "prompt_tokens"),
            ("llm.token_count.completion", "completion_tokens"),
            ("llm.token_count.total", "total_tokens"),
        ] {
            if let Some(n) = usage[src].as_u64() {
                s.set(k, n);
            }
        }
    }
    let (ttft, tpot) = timing.ttft_tpot(completion);
    s.set("llm.ttft_ms", ttft);
    if let Some(t) = tpot {
        s.set("llm.tpot_ms", t);
    }
    if let Some(e) = engine {
        s.set("llm.engine.kind", e.kind.as_str());
        if let Some(v) = e.kv_cache_usage_ratio {
            s.set("llm.engine.kv_cache_usage_ratio", v);
        }
        if let Some(v) = e.queue_waiting {
            s.set("llm.engine.queue_waiting", v);
        }
    }
    if ctx.capture_content {
        s.set("input.value", request["messages"].to_string())
            .set("input.mime_type", "application/json");
        if let Some(out) = body["choices"][0]["message"]["content"].as_str() {
            s.set("output.value", out)
                .set("output.mime_type", "text/plain");
        }
    }
    if status == 200 {
        s.set_ok();
    } else {
        let code = body["error"].as_str().unwrap_or("error");
        s.set("aura.error.code", code).set("error.type", code);
        s.set_error(code, &format!("{status} {code}"));
    }
    let mut done = s.end(ctx.capture_content);
    done.start_ns = start_ns;
    done
}

// ---- engine snapshot ---------------------------------------------------------------------------

/// (kv cache usage metric, queue metric) per engine kind; `None` = engine has no `/metrics` (§3.1).
pub fn engine_metric_names(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "vllm" => Some(("vllm:kv_cache_usage_perc", "vllm:num_requests_waiting")),
        "sglang" => Some(("sglang:token_usage", "sglang:num_queue_reqs")),
        _ => None,
    }
}

/// Prometheus text → (max of usage samples, sum of queue samples) for the two metric names.
pub fn parse_engine_metrics(
    text: &str,
    kv_name: &str,
    queue_name: &str,
) -> (Option<f64>, Option<f64>) {
    let (mut kv, mut queue): (Option<f64>, Option<f64>) = (None, None);
    for line in text.lines() {
        if line.starts_with('#') {
            continue;
        }
        let Some((name_labels, value)) = line.rsplit_once(' ') else {
            continue;
        };
        let name = name_labels.split('{').next().unwrap_or("").trim();
        let Ok(v) = value.trim().parse::<f64>() else {
            continue;
        };
        if !v.is_finite() {
            continue;
        }
        if name == kv_name {
            kv = Some(kv.map_or(v, |m| m.max(v)));
        } else if name == queue_name {
            queue = Some(queue.unwrap_or(0.0) + v);
        }
    }
    (kv, queue)
}

#[derive(Debug, Clone, PartialEq)]
pub struct EngineTarget {
    pub provider: String,
    pub kind: String,
    pub metrics_url: Option<String>,
}

/// providers.json → which provider is which engine and where its `/metrics` is (base URL minus `/v1`).
pub fn engine_targets(providers_json: &str) -> Vec<EngineTarget> {
    let Ok(root) = serde_json::from_str::<Value>(providers_json) else {
        return vec![];
    };
    let list = root["providers"].as_array().cloned().unwrap_or_default();
    list.iter()
        .filter_map(|p| {
            let kind = p["kind"].as_str()?;
            if !matches!(kind, "vllm" | "sglang" | "ollama") {
                return None;
            }
            let provider = p["name"].as_str().unwrap_or(kind).to_string();
            let base = p["baseUrl"]
                .as_str()
                .or(p["base_url"].as_str())
                .unwrap_or("");
            let metrics_url = engine_metric_names(kind)
                .filter(|_| !base.is_empty())
                .map(|_| {
                    let b = base.trim_end_matches('/');
                    format!("{}/metrics", b.strip_suffix("/v1").unwrap_or(b))
                });
            Some(EngineTarget {
                provider,
                kind: kind.into(),
                metrics_url,
            })
        })
        .collect()
}

/// Latest snapshot per provider name. Readers never block on HTTP.
#[derive(Clone, Default)]
pub struct EngineBook(Arc<RwLock<HashMap<String, EngineSnapshot>>>);

impl EngineBook {
    pub fn get(&self, provider: &str) -> Option<EngineSnapshot> {
        self.0.read().ok()?.get(provider).cloned()
    }

    pub fn put(&self, provider: &str, snap: EngineSnapshot) {
        if let Ok(mut m) = self.0.write() {
            m.insert(provider.into(), snap);
        }
    }

    /// Seeds every target (ollama: kind only) and starts one polling thread per `/metrics` target.
    pub fn start(&self, targets: Vec<EngineTarget>, every: Duration) {
        for t in targets {
            self.put(
                &t.provider,
                EngineSnapshot {
                    kind: t.kind.clone(),
                    kv_cache_usage_ratio: None,
                    queue_waiting: None,
                },
            );
            let (Some(url), Some((kv, queue)), false) = (
                t.metrics_url.clone(),
                engine_metric_names(&t.kind),
                every.is_zero(),
            ) else {
                continue;
            };
            let book = self.clone();
            std::thread::spawn(move || loop {
                let text = ureq::get(&url)
                    .timeout(Duration::from_millis(500))
                    .call()
                    .ok()
                    .and_then(|r| r.into_string().ok());
                let (kv_v, q_v) = text
                    .map(|t| parse_engine_metrics(&t, kv, queue))
                    .unwrap_or((None, None));
                book.put(
                    &t.provider,
                    EngineSnapshot {
                        kind: t.kind.clone(),
                        kv_cache_usage_ratio: kv_v,
                        queue_waiting: q_v,
                    },
                );
                std::thread::sleep(every);
            });
        }
    }
}

#[cfg(test)]
mod tests;
