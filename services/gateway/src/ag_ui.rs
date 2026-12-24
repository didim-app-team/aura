//! Stream → client AG-UI (B+ passthrough + legacy Aura translate) · uplink · seq buffer · RunAgentInput.

use serde_json::{json, Map, Value};
use std::collections::VecDeque;
use uuid::Uuid;

const AG_UI_TYPES: &[&str] = &[
    "RUN_STARTED",
    "RUN_FINISHED",
    "RUN_ERROR",
    "TEXT_MESSAGE_START",
    "TEXT_MESSAGE_CONTENT",
    "TEXT_MESSAGE_END",
    "TOOL_CALL_START",
    "TOOL_CALL_ARGS",
    "TOOL_CALL_END",
    "TOOL_CALL_RESULT",
    "STATE_SNAPSHOT",
    "CUSTOM",
    "RAW",
];

pub fn is_ag_ui_event(frame: &Value) -> bool {
    frame
        .get("type")
        .and_then(|v| v.as_str())
        .is_some_and(|t| AG_UI_TYPES.contains(&t))
}

/// B+: pass AG-UI through; legacy Aura frames still translated (이행기).
pub fn normalize_stream_to_ag_ui(frame: &Value) -> Vec<Value> {
    if is_ag_ui_event(frame) {
        vec![frame.clone()]
    } else {
        aura_frame_to_ag_ui(frame)
    }
}

/// Ensure each AG-UI event has a monotonic `seq` (ARCHITECTURE §1 #13 / §3.5).
/// Keeps an existing positive `seq` and advances `next_seq` to `max(next_seq, seq)`.
/// Missing/`0` seq gets `*next_seq += 1` then stamped (covers legacy translate + stale agents).
pub fn stamp_missing_seqs(events: Vec<Value>, next_seq: &mut u64) -> Vec<Value> {
    let mut out = Vec::with_capacity(events.len());
    for mut event in events {
        let existing = event.get("seq").and_then(|v| v.as_u64()).unwrap_or(0);
        if existing == 0 {
            *next_seq = next_seq.saturating_add(1);
            if let Some(obj) = event.as_object_mut() {
                obj.insert("seq".into(), json!(*next_seq));
            }
        } else if existing > *next_seq {
            *next_seq = existing;
        }
        out.push(event);
    }
    out
}

/// Per-run ring buffer for `after_seq` replay (Core lossy mitigation).
#[derive(Debug, Clone)]
pub struct SeqBuffer {
    capacity: usize,
    events: VecDeque<Value>,
}

impl SeqBuffer {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            events: VecDeque::new(),
        }
    }

    pub fn push(&mut self, event: Value) {
        self.events.push_back(event);
        while self.events.len() > self.capacity {
            self.events.pop_front();
        }
    }

    /// Events with `seq` strictly greater than `after_seq`.
    pub fn after(&self, after_seq: u64) -> Vec<Value> {
        self.events
            .iter()
            .filter(|e| e.get("seq").and_then(|v| v.as_u64()).unwrap_or(0) > after_seq)
            .cloned()
            .collect()
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }
}

/// Normalize AG-UI RunAgentInput-shaped body into Aura invoke fields.
/// Gateway always issues `run_id`; client `runId` is ignored.
pub fn normalize_run_agent_input(body: &Value) -> Value {
    let mut out = Map::new();
    if let Some(obj) = body.as_object() {
        for (k, v) in obj {
            out.insert(k.clone(), v.clone());
        }
    }
    // threadId → session_id
    if out.get("session_id").and_then(|v| v.as_str()).unwrap_or("").is_empty() {
        if let Some(tid) = out.get("threadId").cloned().or_else(|| out.get("thread_id").cloned()) {
            out.insert("session_id".into(), tid);
        }
    }
    // messages[last user text] → input.text when input missing/empty
    let needs_text = out
        .get("input")
        .and_then(|v| v.get("text"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .is_empty();
    if needs_text {
        if let Some(msgs) = out.get("messages").and_then(|v| v.as_array()) {
            for m in msgs.iter().rev() {
                let role = m.get("role").and_then(|v| v.as_str()).unwrap_or("");
                if role == "user" {
                    if let Some(content) = m.get("content") {
                        let text = match content {
                            Value::String(s) => s.clone(),
                            Value::Array(parts) => parts
                                .iter()
                                .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                                .collect::<Vec<_>>()
                                .join(""),
                            _ => String::new(),
                        };
                        if !text.is_empty() {
                            let mut input = out
                                .get("input")
                                .and_then(|v| v.as_object().cloned())
                                .unwrap_or_default();
                            input.insert("text".into(), json!(text));
                            out.insert("input".into(), Value::Object(input));
                            break;
                        }
                    }
                }
            }
        }
    }
    // Drop client runId — Gateway issues
    out.remove("runId");
    out.remove("run_id");
    Value::Object(out)
}

/// Translate one internal Aura frame into one or more AG-UI events.
pub fn aura_frame_to_ag_ui(frame: &Value) -> Vec<Value> {
    let t = frame.get("type").and_then(|v| v.as_str()).unwrap_or("");
    match t {
        "run.started" => vec![json!({
            "type": "RUN_STARTED",
            "runId": frame.get("run_id").cloned().unwrap_or(Value::Null),
            "threadId": frame.get("session_id").cloned().unwrap_or(Value::Null),
            "agent": frame.get("agent").cloned().unwrap_or(Value::Null),
            "version": frame.get("version").cloned().unwrap_or(Value::Null),
        })],
        "token" => {
            let delta = frame
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let message_id = frame
                .get("message_id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("msg-{}", Uuid::now_v7()));
            vec![json!({
                "type": "TEXT_MESSAGE_CONTENT",
                "messageId": message_id,
                "delta": delta,
            })]
        }
        "tool.started" => {
            let tool = frame
                .get("tool")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let tool_call_id = frame
                .get("tool_call_id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| format!("call-{}", Uuid::now_v7()));
            vec![json!({
                "type": "TOOL_CALL_START",
                "toolCallId": tool_call_id,
                "toolCallName": tool,
            })]
        }
        "tool.finished" => {
            let tool_call_id = frame
                .get("tool_call_id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or_else(|| "call-unknown".into());
            let mut out = vec![json!({
                "type": "TOOL_CALL_END",
                "toolCallId": tool_call_id,
            })];
            if let Some(summary) = frame.get("summary") {
                out.push(json!({
                    "type": "TOOL_CALL_RESULT",
                    "toolCallId": tool_call_id,
                    "content": summary,
                }));
            }
            out
        }
        "hitl.request" => vec![json!({
            "type": "CUSTOM",
            "name": "hitl.request",
            "value": {
                "interrupt_id": frame.get("interrupt_id").cloned().unwrap_or(Value::Null),
                "payload": frame.get("payload").cloned().unwrap_or(Value::Null),
            },
        })],
        "a2ui" => vec![json!({
            "type": "CUSTOM",
            "name": "a2ui",
            "value": frame.get("messages").cloned()
                .or_else(|| frame.get("payload").cloned())
                .unwrap_or_else(|| frame.clone()),
        })],
        "state.snapshot" => vec![json!({
            "type": "STATE_SNAPSHOT",
            "snapshot": frame.get("state").cloned()
                .or_else(|| frame.get("snapshot").cloned())
                .unwrap_or(Value::Null),
        })],
        "error" => vec![json!({
            "type": "RUN_ERROR",
            "message": frame.get("message").cloned().unwrap_or(Value::Null),
        })],
        "run.completed" => vec![json!({
            "type": "RUN_FINISHED",
        })],
        _ => vec![json!({
            "type": "RAW",
            "event": frame,
        })],
    }
}

pub fn is_terminal_ag_ui(event: &Value) -> bool {
    matches!(
        event.get("type").and_then(|v| v.as_str()),
        Some("RUN_FINISHED") | Some("RUN_ERROR")
    )
}

/// Normalize client AG-UI / control POST body into aura.control payload.
pub fn normalize_control_uplink(body: &Value) -> Result<Value, &'static str> {
    let t = body
        .get("type")
        .and_then(|v| v.as_str())
        .or_else(|| body.get("name").and_then(|v| v.as_str()))
        .unwrap_or("");
    let t_norm = t.to_ascii_lowercase().replace('-', "_");
    match t_norm.as_str() {
        "cancel" | "run_cancel" | "run.cancel" => Ok(json!({ "type": "cancel" })),
        "hitl.resume" | "hitl_resume" => {
            let interrupt_id = body
                .get("interrupt_id")
                .or_else(|| body.pointer("/value/interrupt_id"))
                .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()))
                .cloned()
                .ok_or("interrupt_id_required")?;
            Ok(json!({
                "type": "hitl.resume",
                "interrupt_id": interrupt_id,
                "payload": body.get("payload").cloned()
                    .or_else(|| body.get("value").cloned())
                    .unwrap_or(Value::Null),
            }))
        }
        "tool_result" | "tool.result" => {
            let tool_call_id = body
                .get("toolCallId")
                .or_else(|| body.get("tool_call_id"))
                .cloned()
                .ok_or("tool_call_id_required")?;
            Ok(json!({
                "type": "tool_result",
                "toolCallId": tool_call_id,
                "result": body.get("result").cloned().unwrap_or(Value::Null),
            }))
        }
        "a2ui.action" | "a2ui_action" => Ok(json!({
            "type": "a2ui.action",
            "surfaceId": body.get("surfaceId").or_else(|| body.get("surface_id")).cloned().unwrap_or(Value::Null),
            "payload": body.get("payload").cloned().unwrap_or(Value::Null),
        })),
        "custom" => {
            let name = body
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            match name.as_str() {
                "hitl.resume" | "hitl_resume" => normalize_control_uplink(&json!({
                    "type": "hitl.resume",
                    "interrupt_id": body.pointer("/value/interrupt_id"),
                    "payload": body.get("value"),
                })),
                "a2ui.action" | "a2ui_action" => normalize_control_uplink(&json!({
                    "type": "a2ui.action",
                    "surfaceId": body.pointer("/value/surfaceId"),
                    "payload": body.get("value"),
                })),
                _ => Err("unsupported_control_type"),
            }
        }
        _ => Err("unsupported_control_type"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn translates_token_and_lifecycle() {
        let started = aura_frame_to_ag_ui(&json!({
            "type": "run.started",
            "run_id": "r1",
            "session_id": "s1",
            "agent": "demo",
            "version": "1.0.0",
        }));
        assert_eq!(started[0]["type"], "RUN_STARTED");
        assert_eq!(started[0]["runId"], "r1");

        let token = aura_frame_to_ag_ui(&json!({"type": "token", "text": "hi", "message_id": "m1"}));
        assert_eq!(token[0]["type"], "TEXT_MESSAGE_CONTENT");
        assert_eq!(token[0]["delta"], "hi");
        assert_eq!(token[0]["messageId"], "m1");

        let done = aura_frame_to_ag_ui(&json!({"type": "run.completed"}));
        assert!(is_terminal_ag_ui(&done[0]));
        let err = aura_frame_to_ag_ui(&json!({"type": "error", "message": "x"}));
        assert!(is_terminal_ag_ui(&err[0]));
    }

    #[test]
    fn translates_tools_hitl_a2ui() {
        let start = aura_frame_to_ag_ui(&json!({
            "type": "tool.started",
            "tool": "search",
            "tool_call_id": "c1",
        }));
        assert_eq!(start[0]["type"], "TOOL_CALL_START");
        assert_eq!(start[0]["toolCallName"], "search");

        let fin = aura_frame_to_ag_ui(&json!({
            "type": "tool.finished",
            "tool_call_id": "c1",
            "summary": "ok",
        }));
        assert_eq!(fin[0]["type"], "TOOL_CALL_END");
        assert_eq!(fin[1]["type"], "TOOL_CALL_RESULT");

        let hitl = aura_frame_to_ag_ui(&json!({
            "type": "hitl.request",
            "interrupt_id": "i1",
            "payload": {"q": 1},
        }));
        assert_eq!(hitl[0]["type"], "CUSTOM");
        assert_eq!(hitl[0]["name"], "hitl.request");

        let a2 = aura_frame_to_ag_ui(&json!({
            "type": "a2ui",
            "messages": [{"createSurface": {}}],
        }));
        assert_eq!(a2[0]["name"], "a2ui");
    }

    #[test]
    fn normalizes_uplink() {
        assert_eq!(
            normalize_control_uplink(&json!({"type": "cancel"})).unwrap()["type"],
            "cancel"
        );
        let hitl = normalize_control_uplink(&json!({
            "type": "hitl.resume",
            "interrupt_id": "i1",
            "payload": {"ok": true},
        }))
        .unwrap();
        assert_eq!(hitl["type"], "hitl.resume");
        assert_eq!(hitl["interrupt_id"], "i1");

        let tool = normalize_control_uplink(&json!({
            "type": "tool_result",
            "toolCallId": "c1",
            "result": 42,
        }))
        .unwrap();
        assert_eq!(tool["toolCallId"], "c1");

        assert!(normalize_control_uplink(&json!({"type": "nope"})).is_err());
    }

    #[test]
    fn passthrough_ag_ui_and_seq_buffer() {
        let ev = json!({"type": "TEXT_MESSAGE_CONTENT", "messageId": "m", "delta": "a", "seq": 3});
        let out = normalize_stream_to_ag_ui(&ev);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["seq"], 3);
        assert!(is_ag_ui_event(&ev));
        let cut = json!({"type": "CUSTOM", "name": "answer.truncated", "value": {"tool_call": false}, "seq": 4});
        assert_eq!(normalize_stream_to_ag_ui(&cut), vec![cut]);

        let mut buf = SeqBuffer::new(2);
        buf.push(json!({"type": "RUN_STARTED", "seq": 1}));
        buf.push(json!({"type": "TEXT_MESSAGE_CONTENT", "seq": 2}));
        buf.push(json!({"type": "RUN_FINISHED", "seq": 3}));
        assert_eq!(buf.len(), 2);
        let replay = buf.after(1);
        assert_eq!(replay.len(), 2);
        assert_eq!(replay[0]["seq"], 2);
    }

    #[test]
    fn stamps_missing_seq_on_legacy_translate() {
        let legacy = normalize_stream_to_ag_ui(&json!({
            "type": "run.started",
            "run_id": "r1",
            "session_id": "s1",
            "agent": "demo",
            "version": "1",
        }));
        assert!(legacy[0].get("seq").is_none());
        let mut next = 0u64;
        let stamped = stamp_missing_seqs(legacy, &mut next);
        assert_eq!(stamped[0]["seq"], 1);
        assert_eq!(next, 1);

        let token = normalize_stream_to_ag_ui(&json!({
            "type": "token",
            "text": "hi",
            "message_id": "m1",
        }));
        let stamped2 = stamp_missing_seqs(token, &mut next);
        assert_eq!(stamped2[0]["seq"], 2);
        assert_eq!(next, 2);

        let done = normalize_stream_to_ag_ui(&json!({"type": "run.completed"}));
        let stamped3 = stamp_missing_seqs(done, &mut next);
        assert_eq!(stamped3[0]["type"], "RUN_FINISHED");
        assert_eq!(stamped3[0]["seq"], 3);
        assert_eq!(next, 3);
    }

    #[test]
    fn keeps_agent_seq_and_advances_cursor() {
        let mut next = 0u64;
        let kept = stamp_missing_seqs(
            vec![json!({"type": "RUN_STARTED", "seq": 5})],
            &mut next,
        );
        assert_eq!(kept[0]["seq"], 5);
        assert_eq!(next, 5);
        let filled = stamp_missing_seqs(
            vec![json!({"type": "RUN_FINISHED"})],
            &mut next,
        );
        assert_eq!(filled[0]["seq"], 6);
        assert_eq!(next, 6);
    }

    #[test]
    fn normalizes_run_agent_input() {
        let body = json!({
            "agent": "demo",
            "version": "1",
            "threadId": "th-1",
            "runId": "client-should-ignore",
            "messages": [{"role": "user", "content": "hello"}],
            "tools": [],
            "state": {"x": 1},
        });
        let n = normalize_run_agent_input(&body);
        assert_eq!(n["session_id"], "th-1");
        assert_eq!(n["input"]["text"], "hello");
        assert!(n.get("runId").is_none());
        assert!(n.get("run_id").is_none());
        assert_eq!(n["state"]["x"], 1);
    }
}
