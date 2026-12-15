//! OpenAI-compatible SSE (`stream: true`) → content deltas + one assembled [`ProviderResponse`].

use crate::ProviderResponse;
use serde_json::{json, Value};

#[derive(Debug, Default)]
pub struct StreamAccumulator {
    id: Option<String>,
    model: Option<String>,
    content: String,
    /// index → (id, name, arguments)
    tool_calls: Vec<(String, String, String)>,
    finish_reason: Option<String>,
    prompt_tokens: u64,
    completion_tokens: u64,
    /// `data: [DONE]` seen.
    pub done: bool,
}

impl StreamAccumulator {
    /// Feed one SSE line. Returns the content delta it carried, if any.
    pub fn push_line(&mut self, line: &str) -> Option<String> {
        let data = line.trim_end_matches('\r').strip_prefix("data:")?.trim_start();
        if data == "[DONE]" {
            self.done = true;
            return None;
        }
        let chunk: Value = serde_json::from_str(data).ok()?;
        if self.id.is_none() {
            self.id = chunk.get("id").and_then(Value::as_str).map(str::to_string);
        }
        if self.model.is_none() {
            self.model = chunk.get("model").and_then(Value::as_str).map(str::to_string);
        }
        if let Some(u) = chunk.get("usage").filter(|u| !u.is_null()) {
            self.prompt_tokens = u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
            self.completion_tokens = u.get("completion_tokens").and_then(Value::as_u64).unwrap_or(0);
        }
        let choice = chunk.pointer("/choices/0")?;
        if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
            self.finish_reason = Some(fr.to_string());
        }
        let delta = choice.get("delta")?;
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for (pos, call) in calls.iter().enumerate() {
                let idx = call.get("index").and_then(Value::as_u64).map(|i| i as usize).unwrap_or(pos);
                while self.tool_calls.len() <= idx {
                    self.tool_calls.push(Default::default());
                }
                let slot = &mut self.tool_calls[idx];
                if let Some(id) = call.get("id").and_then(Value::as_str) {
                    slot.0 = id.to_string();
                }
                if let Some(name) = call.pointer("/function/name").and_then(Value::as_str) {
                    slot.1 = name.to_string();
                }
                if let Some(args) = call.pointer("/function/arguments").and_then(Value::as_str) {
                    slot.2.push_str(args);
                }
            }
        }
        let piece = delta.get("content").and_then(Value::as_str).filter(|c| !c.is_empty())?;
        self.content.push_str(piece);
        Some(piece.to_string())
    }

    pub fn finish(self, provider: &str, fallback_model: &str) -> ProviderResponse {
        let tool_calls = if self.tool_calls.is_empty() {
            None
        } else {
            Some(Value::Array(
                self.tool_calls
                    .into_iter()
                    .map(|(id, name, args)| {
                        json!({"id": id, "type": "function", "function": {"name": name, "arguments": args}})
                    })
                    .collect(),
            ))
        };
        let finish_reason = self.finish_reason.unwrap_or_else(|| {
            if tool_calls.is_some() { "tool_calls" } else { "stop" }.to_string()
        });
        ProviderResponse {
            id: self.id.unwrap_or_else(|| "openai-compat".into()),
            model: self.model.unwrap_or_else(|| fallback_model.to_string()),
            content: self.content,
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            provider: provider.to_string(),
            tool_calls,
            finish_reason,
        }
    }
}
