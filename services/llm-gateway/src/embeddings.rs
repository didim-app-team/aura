//! `POST /v1/embeddings` — one configured model (`providers.json` `embeddings`), OpenAI shape.
//! No routing and no fallback: vectors of two models must never be mixed (ARCHITECTURE §6.2.1).

use crate::{
    BillingStore, ChatResult, LlmRateLimiter, OpenAiCompatProvider, TenantBudgetBook, UsageEntry,
};
use serde_json::{json, Value};

/// TEI refuses more per call (`max_client_batch_size`).
pub const MAX_EMBEDDING_INPUTS: usize = 64;

pub trait EmbeddingBackend: Send + Sync {
    /// Raw provider reply. Err = (HTTP status when the provider answered, message).
    fn call(&self, model: &str, inputs: &[String]) -> Result<Value, (Option<u16>, String)>;
    fn call_tenant(
        &self,
        _tenant_id: &str,
        model: &str,
        inputs: &[String],
    ) -> Result<Value, (Option<u16>, String)> {
        self.call(model, inputs)
    }

    /// Nopsy hop returns upstream 4xx as-is (ARCHITECTURE §9.4).
    fn hop_passthrough_4xx(&self) -> bool {
        false
    }
}

pub struct EmbeddingProvider {
    pub name: String,
    pub model: String,
    /// 0 for a self-hosted model.
    pub usd_per_million_tokens: f64,
    pub backend: Box<dyn EmbeddingBackend>,
}

impl EmbeddingBackend for OpenAiCompatProvider {
    fn call(&self, model: &str, inputs: &[String]) -> Result<Value, (Option<u16>, String)> {
        let resp = self.post("embeddings", &json!({"model": model, "input": inputs}))?;
        resp.into_json().map_err(|e| (None, e.to_string()))
    }
}

/// `None` when the key is absent or incomplete → 503 `embeddings_not_configured`.
pub fn embedding_provider_from_json(raw: &str) -> Option<EmbeddingProvider> {
    let root: Value = serde_json::from_str(raw).ok()?;
    let cfg = root.get("embeddings")?;
    let text = |k: &str| cfg.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
    let kind = text("kind")?;
    let model = text("model")?.to_string();
    let name = text("name").unwrap_or(kind).to_string();
    let usd = cfg
        .get("usdPerMillionTokens")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    if kind == "nopsy" {
        let hop = crate::hop::NopsyHopProvider::from_config(cfg, crate::hop::keys())?;
        return Some(EmbeddingProvider {
            name,
            model,
            usd_per_million_tokens: usd,
            backend: Box::new(hop),
        });
    }
    let mut http = OpenAiCompatProvider::from_config(cfg, kind)?;
    http.timeout_ms = 10_000;
    Some(EmbeddingProvider {
        name,
        model,
        usd_per_million_tokens: usd,
        backend: Box::new(http),
    })
}

fn refuse(status: u16, code: &str) -> ChatResult {
    ChatResult {
        status,
        body: json!({"error": code}),
    }
}

/// `input`: one text or an array of 1..=64 non-empty texts.
fn parse_inputs(body: &Value) -> Result<Vec<String>, &'static str> {
    let inputs: Vec<String> = match body.get("input") {
        Some(Value::String(s)) => vec![s.clone()],
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| v.as_str().map(str::to_string))
            .collect::<Option<_>>()
            .ok_or("input_invalid")?,
        _ => return Err("input_required"),
    };
    if inputs.is_empty() || inputs.iter().any(|s| s.trim().is_empty()) {
        return Err("input_required");
    }
    if inputs.len() > MAX_EMBEDDING_INPUTS {
        return Err("too_many_inputs");
    }
    Ok(inputs)
}

/// Vectors in input order; anything incomplete is an error, never a shifted or shortened list.
fn parse_vectors(reply: &Value, want: usize) -> Option<Vec<Vec<f64>>> {
    let data = reply.get("data")?.as_array()?;
    let mut out: Vec<Option<Vec<f64>>> = vec![None; want];
    for d in data {
        let slot = out.get_mut(d.get("index")?.as_u64()? as usize)?;
        let v: Vec<f64> = d
            .get("embedding")?
            .as_array()?
            .iter()
            .map(Value::as_f64)
            .collect::<Option<_>>()?;
        if v.is_empty() || slot.replace(v).is_some() {
            return None;
        }
    }
    let out: Vec<Vec<f64>> = out.into_iter().collect::<Option<_>>()?;
    out.iter().all(|v| v.len() == out[0].len()).then_some(out)
}

pub fn embeddings(
    tenant_id: &str,
    body: &Value,
    provider: Option<&EmbeddingProvider>,
    billing: &BillingStore,
    rate: &LlmRateLimiter,
    budget: &TenantBudgetBook,
) -> ChatResult {
    if tenant_id.is_empty() {
        return refuse(400, "tenant_id_required");
    }
    if let Err(code) = parse_inputs(body) {
        return refuse(400, code);
    }
    let Some(p) = provider else {
        return refuse(503, "embeddings_not_configured");
    };
    // The caller stores vectors under its model name, so serving another model must fail.
    if body
        .get("model")
        .is_some_and(|m| m.as_str() != Some(&p.model))
    {
        return refuse(400, "model_not_available");
    }
    if !rate.try_acquire(tenant_id) {
        return refuse(429, "rate_limited");
    }
    if budget.check_exceeded(tenant_id, billing).is_some() {
        return refuse(402, "budget_exceeded");
    }
    let mut embed_body = body.clone();
    embed_body["model"] = json!(p.model.clone());
    let mut canon = crate::nopsy_pipe::canonical_embeddings_owned(tenant_id, &p.model, embed_body);
    let guarded = match crate::nopsy_pipe::inspect(&mut canon) {
        Ok(g) => g,
        Err(_) => return refuse(400, "guardrail_blocked"),
    };
    let inputs = match parse_inputs(&guarded.body) {
        Ok(i) => i,
        Err(code) => return refuse(400, code),
    };
    let reply = match p.backend.call_tenant(tenant_id, &p.model, &inputs) {
        Ok(r) => r,
        // Too long or malformed text: the same request can never succeed. All other failures can.
        Err((Some(401 | 403), ref msg)) if msg == crate::hop::KEY_MISSING => {
            return refuse(403, crate::hop::KEY_MISSING);
        }
        Err((Some(400), ref msg)) if msg == crate::hop::VIRTUAL_MODEL => {
            return refuse(400, crate::hop::VIRTUAL_MODEL);
        }
        Err((Some(status), _))
            if p.backend.hop_passthrough_4xx()
                && (400..500).contains(&status)
                && status != 408
                && status != 429 =>
        {
            return refuse(status, "provider_rejected");
        }
        Err((Some(400 | 413 | 422), _)) => return refuse(422, "input_rejected"),
        Err((Some(status @ (401 | 403)), _)) => return refuse(status, "provider_rejected"),
        // `post` logged why.
        Err(_) => {
            return refuse(502, "provider_error");
        }
    };
    let Some(vectors) = parse_vectors(&reply, inputs.len()) else {
        return refuse(502, "provider_bad_reply");
    };
    let tokens = reply
        .pointer("/usage/prompt_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    billing.record(UsageEntry {
        tenant_id: tenant_id.to_string(),
        prompt_tokens: tokens,
        completion_tokens: 0,
        cost_usd: tokens as f64 * p.usd_per_million_tokens / 1e6,
        provider: p.name.clone(),
        fallback_used: false,
        route_tier: Some("embeddings".into()),
        recorded_at_ms: budget.now_ms(),
    });
    let data: Vec<Value> = vectors
        .into_iter()
        .enumerate()
        .map(|(i, v)| json!({"object": "embedding", "index": i, "embedding": v}))
        .collect();
    ChatResult {
        status: 200,
        body: json!({
            "object": "list",
            "model": p.model,
            "data": data,
            "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::BudgetPolicy;
    use std::sync::{Arc, Mutex};

    type Reply = Result<Value, (Option<u16>, String)>;
    struct Fake(Mutex<Vec<Vec<String>>>, Reply);
    impl EmbeddingBackend for Arc<Fake> {
        fn call(&self, model: &str, inputs: &[String]) -> Reply {
            assert_eq!(model, "m");
            self.0.lock().unwrap().push(inputs.to_vec());
            self.1.clone()
        }
    }
    fn setup(reply: Reply) -> (Arc<Fake>, EmbeddingProvider) {
        let f = Arc::new(Fake(Mutex::default(), reply));
        let p = EmbeddingProvider {
            name: "p".into(),
            model: "m".into(),
            usd_per_million_tokens: 2.0,
            backend: Box::new(f.clone()),
        };
        (f, p)
    }
    fn vec_reply(rows: &[(u64, Value)]) -> Value {
        let data: Vec<Value> = rows
            .iter()
            .map(|(i, v)| json!({"index": i, "embedding": v}))
            .collect();
        json!({"data": data, "usage": {"prompt_tokens": 500_000}})
    }
    fn run(body: Value, p: Option<&EmbeddingProvider>, billing: &BillingStore) -> (u16, Value) {
        let now: Arc<dyn Fn() -> u64 + Send + Sync> = Arc::new(|| 1000);
        let budget = TenantBudgetBook::new(None, now.clone());
        budget.set_tenant(
            "poor",
            BudgetPolicy {
                max_budget: 0.5,
                budget_duration_ms: 5000,
                budget_duration: "5s".into(),
            },
        );
        let r = embeddings(
            body["t"].as_str().unwrap_or("t"),
            &body,
            p,
            billing,
            &LlmRateLimiter::new(1.0, 1.0, now),
            &budget,
        );
        (r.status, r.body)
    }

    #[test]
    fn vectors_come_back_in_input_order_and_are_billed() {
        let (f, p) = setup(Ok(vec_reply(&[(1, json!([0, 1])), (0, json!([1, 0.5]))])));
        let billing = BillingStore::default();
        let (status, body) = run(
            json!({"input": ["a", "b"], "model": "m"}),
            Some(&p),
            &billing,
        );
        assert_eq!((status, &body["model"]), (200, &json!("m")));
        assert_eq!(body["data"][0]["embedding"], json!([1.0, 0.5]));
        assert_eq!(body["data"][1]["embedding"], json!([0.0, 1.0]));
        assert_eq!(f.0.lock().unwrap()[0], ["a", "b"]);
        assert_eq!(billing.usage("t")["cost_usd"], 1.0);
    }

    #[test]
    fn bad_requests_never_reach_the_provider() {
        let (f, p) = setup(Ok(json!({})));
        let b = BillingStore::default();
        for (body, status, code) in [
            (json!({"t": "", "input": "a"}), 400, "tenant_id_required"),
            (json!({}), 400, "input_required"),
            (json!({"input": []}), 400, "input_required"),
            (json!({"input": ["a", " "]}), 400, "input_required"),
            (json!({"input": ["a", 1]}), 400, "input_invalid"),
            (json!({"input": vec!["a"; 65]}), 400, "too_many_inputs"),
            (
                json!({"input": "a", "model": "other"}),
                400,
                "model_not_available",
            ),
        ] {
            assert_eq!(run(body, Some(&p), &b), (status, json!({"error": code})));
        }
        assert_eq!(run(json!({"input": "a"}), None, &b).0, 503);
        b.record(UsageEntry {
            tenant_id: "poor".into(),
            prompt_tokens: 0,
            completion_tokens: 0,
            cost_usd: 1.0,
            provider: "x".into(),
            fallback_used: false,
            route_tier: None,
            recorded_at_ms: 1000,
        });
        assert_eq!(run(json!({"t": "poor", "input": "a"}), Some(&p), &b).0, 402);
        assert!(f.0.lock().unwrap().is_empty());
    }

    #[test]
    fn provider_failures_say_whether_a_retry_can_help() {
        let b = BillingStore::default();
        for (reply, status) in [
            (Err((Some(413), String::new())), 422),
            (Err((Some(401), String::new())), 401),
            (Err((Some(429), String::new())), 502),
            (Err((None, "refused".into())), 502),
            (Ok(json!({})), 502),
            (Ok(vec_reply(&[(0, json!([1]))])), 502), // one missing
            (Ok(vec_reply(&[(0, json!([1])), (0, json!([1]))])), 502), // the same one twice
            (Ok(vec_reply(&[(0, json!([1])), (2, json!([1]))])), 502), // unknown index
            (Ok(vec_reply(&[(0, json!([1])), (1, json!([1, 2]))])), 502), // different sizes
            (Ok(vec_reply(&[(0, json!([1])), (1, json!([null]))])), 502),
        ] {
            let (_, p) = setup(reply);
            assert_eq!(run(json!({"input": ["a", "b"]}), Some(&p), &b).0, status);
        }
        assert_eq!(b.usage("t")["entries"], json!([]));
    }

    #[test]
    fn config_needs_a_model_and_an_address() {
        let p = embedding_provider_from_json(r#"{"embeddings": {"kind": "openai", "model": "BAAI/bge-m3", "baseUrl": "http://e/v1"}}"#).unwrap();
        assert_eq!(
            (p.name.as_str(), p.model.as_str(), p.usd_per_million_tokens),
            ("openai", "BAAI/bge-m3", 0.0)
        );
        for raw in [
            "{}",
            "x",
            r#"{"embeddings": {"kind": "openai"}}"#,
            r#"{"embeddings": {"kind": "stub", "model": "m"}}"#,
        ] {
            assert!(embedding_provider_from_json(raw).is_none(), "{raw}");
        }
    }
}
