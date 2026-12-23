//! Aura Gateway core (ARCHITECTURE §1 #13·#16 · §2.2) — AG-UI B+ + Fair Queue.

mod ag_ui;
mod approval;
mod authn;
mod quota_kv;
mod rate_limit;
mod run_trace;

pub use ag_ui::*;
pub use approval::*;
pub use authn::Authn;
pub use quota_kv::*;
pub use rate_limit::*;
pub use run_trace::RunSpans;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;
use uuid::Uuid;

pub const TASK_AGENT_INVOKE: &str = "aura.tasks.agent.invoke";
pub const STREAM_PREFIX: &str = "aura.stream.";
pub const CONTROL_PREFIX: &str = "aura.control.";
pub const CLIENT_PROTOCOL: &str = "ag-ui";
pub const STREAM_FRAME_TYPES: &[&str] = &[
    // B+ AG-UI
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
    // legacy Aura (이행기)
    "run.started",
    "token",
    "tool.started",
    "tool.finished",
    "hitl.request",
    "a2ui",
    "state.snapshot",
    "error",
    "run.completed",
];

#[cfg(test)]
mod parity_tests;

#[derive(Debug, Clone)]
pub struct Principal {
    pub id: String,
    pub tenant_id: String,
}

pub fn issue_run_id() -> String {
    Uuid::now_v7().to_string()
}

pub fn is_uuid_v7(id: &str) -> bool {
    match Uuid::parse_str(id) {
        Ok(u) => u.get_version() == Some(uuid::Version::SortRand),
        Err(_) => false,
    }
}

fn validate_run_id_token(run_id: &str) -> Result<(), GatewayError> {
    if run_id.is_empty() {
        return Err(GatewayError::bad("run_id_required", 400));
    }
    if run_id.contains('*') || run_id.contains('>') || run_id.contains('.') {
        return Err(GatewayError::bad("run_id_invalid", 400));
    }
    Ok(())
}

pub fn build_stream_subject(run_id: &str) -> Result<String, GatewayError> {
    validate_run_id_token(run_id)?;
    Ok(format!("{STREAM_PREFIX}{run_id}"))
}

pub fn build_control_subject(run_id: &str) -> Result<String, GatewayError> {
    validate_run_id_token(run_id)?;
    Ok(format!("{CONTROL_PREFIX}{run_id}"))
}

pub fn assert_exact_stream_subject(subject: &str, run_id: &str) -> Result<String, GatewayError> {
    if subject.contains('*') || subject.contains('>') {
        return Err(GatewayError::bad("stream_wildcard_forbidden", 400));
    }
    let expected = build_stream_subject(run_id)?;
    if subject != expected {
        return Err(GatewayError::bad("stream_subject_mismatch", 400));
    }
    Ok(expected)
}

pub fn assert_exact_control_subject(subject: &str, run_id: &str) -> Result<String, GatewayError> {
    if subject.contains('*') || subject.contains('>') {
        return Err(GatewayError::bad("control_wildcard_forbidden", 400));
    }
    let expected = build_control_subject(run_id)?;
    if subject != expected {
        return Err(GatewayError::bad("control_subject_mismatch", 400));
    }
    Ok(expected)
}

pub fn validate_principal(principal: Option<&Principal>) -> Result<(), GatewayError> {
    let Some(p) = principal else {
        return Err(GatewayError::bad("principal_required", 401));
    };
    if p.id.is_empty() {
        return Err(GatewayError::bad("principal_id_required", 401));
    }
    if p.tenant_id.is_empty() {
        return Err(GatewayError::bad("principal_tenant_id_required", 401));
    }
    Ok(())
}

#[derive(Debug, Clone)]
struct RunRecord {
    principal_id: String,
    tenant_id: String,
    /// Questions shown to the user and not answered yet, by interrupt id (hitl-approval.md §4.3).
    interrupts: HashMap<String, PendingInterrupt>,
}

#[derive(Default)]
pub struct RunRegistry {
    runs: Mutex<HashMap<String, RunRecord>>,
}

impl RunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, run_id: &str, principal: &Principal) -> Result<(), GatewayError> {
        validate_principal(Some(principal))?;
        if run_id.is_empty() {
            return Err(GatewayError::bad("run_id_required", 400));
        }
        self.runs.lock().unwrap().insert(
            run_id.to_string(),
            RunRecord {
                principal_id: principal.id.clone(),
                tenant_id: principal.tenant_id.clone(),
                interrupts: HashMap::new(),
            },
        );
        Ok(())
    }

    /// Call for every event before it reaches the user.
    pub fn observe(&self, run_id: &str, event: &Value) {
        let mut runs = self.runs.lock().unwrap();
        let Some(run) = runs.get_mut(run_id) else { return };
        if is_terminal_ag_ui(event) {
            run.interrupts.clear();
        } else if let Some((id, pending)) = read_interrupt(event) {
            run.interrupts.insert(id, pending);
        }
    }

    /// Removes the interrupt only when `use_it` accepts it. One lock, so two answers cannot both win.
    fn take_interrupt<T>(
        &self,
        run_id: &str,
        interrupt_id: &str,
        use_it: impl FnOnce(&PendingInterrupt) -> Result<T, GatewayError>,
    ) -> Result<T, GatewayError> {
        let mut runs = self.runs.lock().unwrap();
        let pending = runs.get_mut(run_id).map(|r| &mut r.interrupts);
        let Some(all) = pending.filter(|p| p.contains_key(interrupt_id)) else {
            return Err(GatewayError::bad("interrupt_not_pending", 409));
        };
        let out = use_it(&all[interrupt_id])?;
        all.remove(interrupt_id);
        Ok(out)
    }

    fn put_interrupt(&self, run_id: &str, interrupt_id: String, pending: PendingInterrupt) {
        if let Some(run) = self.runs.lock().unwrap().get_mut(run_id) {
            run.interrupts.insert(interrupt_id, pending);
        }
    }

    pub fn authorize(&self, run_id: &str, principal: &Principal) -> Result<(), GatewayError> {
        validate_principal(Some(principal))?;
        let map = self.runs.lock().unwrap();
        let Some(owned) = map.get(run_id) else {
            return Err(GatewayError::bad("run_not_found", 404));
        };
        if owned.principal_id != principal.id {
            return Err(GatewayError::bad("principal_forbidden", 403));
        }
        if owned.tenant_id != principal.tenant_id {
            return Err(GatewayError::bad("tenant_forbidden", 403));
        }
        Ok(())
    }

    pub fn tenant_of(&self, run_id: &str) -> Option<String> {
        self.runs
            .lock()
            .unwrap()
            .get(run_id)
            .map(|r| r.tenant_id.clone())
    }
}

#[derive(Debug, Clone)]
pub struct GatewayError {
    pub message: String,
    pub status: u16,
    pub retry_after_ms: Option<u64>,
}

impl GatewayError {
    fn bad(msg: &str, status: u16) -> Self {
        Self {
            message: msg.into(),
            status,
            retry_after_ms: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SubmitResult {
    pub run_id: String,
    pub stream: bool,
    pub stream_subject: String,
    pub control_subject: String,
    pub protocol: &'static str,
    pub agent: String,
    pub version: String,
}

/// Task-bridge routing stamp from `control.resolve.done` (not client-supplied).
#[derive(Debug, Clone)]
pub struct ResolvedRuntime {
    pub runtime: String,
    pub function: Option<String>,
}

pub const RPC_CONTROL_RESOLVE: &str = "aura.rpc.control.resolve";
pub const RPC_GATEWAY_QUOTA: &str = "aura.rpc.gateway.quota";

/// Bridge → Gateway `POST /rpc` body for Admin Phase 2 quota get/reset.
pub async fn handle_quota_rpc(
    req: &Value,
    limiter: &TenantRateLimiter,
) -> (u16, Value) {
    let tenant_id = req
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if tenant_id.is_empty() {
        return (400, json!({ "error": "tenant_id_required" }));
    }
    let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
    match op {
        "get" => match limiter.peek(tenant_id).await {
            Ok(p) => (
                200,
                json!({
                    "tenant_id": p.tenant_id,
                    "present": p.present,
                    "tokens": p.tokens,
                    "inflight": p.inflight,
                    "run_count": p.run_count,
                    "updated_at_ms": p.updated_at_ms,
                    "limits": {
                        "ratePerSec": p.limits.rate_per_sec,
                        "burst": p.limits.burst,
                        "maxInflight": p.limits.max_inflight,
                    }
                }),
            ),
            Err(e) if e == "quota_unavailable" => (503, json!({ "ok": false, "error": e })),
            Err(e) => (400, json!({ "error": e })),
        },
        "reset" => match limiter.reset_counters(tenant_id).await {
            Ok(true) => (
                200,
                json!({
                    "ok": true,
                    "reset": true,
                    "tenant_id": tenant_id,
                }),
            ),
            Ok(false) => (503, json!({ "ok": false, "error": "quota_reset_failed" })),
            Err(e) if e == "quota_cas_contention" || e == "quota_unavailable" => {
                (503, json!({ "ok": false, "error": e }))
            }
            Err(e) => (400, json!({ "ok": false, "error": e })),
        },
        _ => (400, json!({ "error": "quota_op_invalid" })),
    }
}

/// Extract `runtime` (+ optional `function` for custom) from control.resolve response.
pub fn runtime_stamp_from_resolve(done: &Value) -> Result<ResolvedRuntime, GatewayError> {
    match done.get("type").and_then(|t| t.as_str()) {
        Some("control.resolve.done") => {
            let runtime = done
                .get("runtime")
                .and_then(|v| v.as_str())
                .unwrap_or("nodejs");
            if !matches!(runtime, "nodejs" | "python" | "custom") {
                return Err(GatewayError::bad(
                    &format!("unsupported_runtime:{runtime}"),
                    400,
                ));
            }
            let function = done
                .get("function")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if runtime == "custom" && function.is_none() {
                return Err(GatewayError::bad("custom_function_required", 400));
            }
            Ok(ResolvedRuntime {
                runtime: runtime.to_string(),
                function,
            })
        }
        Some("control.resolve.error") => {
            let err = done
                .get("error")
                .and_then(|e| e.as_str())
                .unwrap_or("resolve_error");
            let status = if err == "source_not_found" || err == "source_not_active" {
                404
            } else {
                400
            };
            Err(GatewayError::bad(err, status))
        }
        _ => Err(GatewayError::bad("resolve_invalid_response", 502)),
    }
}

pub fn build_resolve_request(principal: &Principal, agent: &str, version: &str) -> Value {
    json!({
        "tenant_id": principal.tenant_id,
        "kind": "agent",
        "name": agent,
        "version": version,
        "principal": { "id": principal.id, "tenant_id": principal.tenant_id },
    })
}

pub async fn submit_agent_invoke(
    body: &Value,
    principal: &Principal,
    registry: &RunRegistry,
    rate_limiter: &TenantRateLimiter,
    publish_task: impl FnOnce(String, Value) -> Result<(), String>,
) -> Result<SubmitResult, GatewayError> {
    submit_agent_invoke_with_runtime(body, principal, registry, rate_limiter, None, publish_task)
        .await
}

/// Stamp task `runtime` for task-bridge (`nodejs`|`python`|`custom`).
/// Prefer `control.resolve`; `None` defaults to `nodejs` (unit tests).
pub async fn submit_agent_invoke_with_runtime(
    body: &Value,
    principal: &Principal,
    registry: &RunRegistry,
    rate_limiter: &TenantRateLimiter,
    resolved: Option<&ResolvedRuntime>,
    publish_task: impl FnOnce(String, Value) -> Result<(), String>,
) -> Result<SubmitResult, GatewayError> {
    validate_principal(Some(principal))?;
    let body = normalize_run_agent_input(body);
    let agent = body
        .get("agent")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| GatewayError::bad("agent_required", 400))?;
    let version = body
        .get("version")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| GatewayError::bad("version_required", 400))?;
    for forbidden in ["bundle", "bundle_uri", "cfg", "config", "secrets", "runtime", "function"] {
        if body.get(forbidden).is_some() {
            return Err(GatewayError::bad("identifiers_only", 400));
        }
    }

    let run_id = issue_run_id();
    if !is_uuid_v7(&run_id) {
        return Err(GatewayError::bad("run_id_not_uuidv7", 500));
    }

    rate_limiter
        .try_acquire(&principal.tenant_id, &run_id)
        .await
        .map_err(|e| GatewayError {
            message: e.error,
            status: e.status,
            retry_after_ms: Some(e.retry_after_ms),
        })?;

    registry.register(&run_id, principal)?;

    let stream = body
        .get("stream")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let (runtime, function) = match resolved {
        Some(r) => (r.runtime.as_str(), r.function.as_deref()),
        None => ("nodejs", None),
    };
    if !matches!(runtime, "nodejs" | "python" | "custom") {
        rate_limiter.release(&principal.tenant_id, &run_id).await;
        return Err(GatewayError::bad(
            &format!("unsupported_runtime:{runtime}"),
            400,
        ));
    }
    let mut task = json!({
        "run_id": run_id,
        "agent": agent,
        "version": version,
        "input": body.get("input").cloned().unwrap_or_else(|| json!({})),
        "session_id": body.get("session_id").cloned().unwrap_or(Value::Null),
        "stream": stream,
        "runtime": runtime,
        "principal": { "id": principal.id, "tenant_id": principal.tenant_id },
    });
    for key in ["messages", "tools", "context", "state", "forwardedProps", "after_seq"] {
        if let Some(v) = body.get(key) {
            task[key] = v.clone();
        }
    }
    if let Some(fn_name) = function {
        task["function"] = json!(fn_name);
    }

    if let Err(e) = publish_task(TASK_AGENT_INVOKE.to_string(), task) {
        rate_limiter.release(&principal.tenant_id, &run_id).await;
        return Err(GatewayError::bad(&e, 500));
    }

    Ok(SubmitResult {
        run_id: run_id.clone(),
        stream,
        stream_subject: build_stream_subject(&run_id)?,
        control_subject: build_control_subject(&run_id)?,
        protocol: CLIENT_PROTOCOL,
        agent: agent.to_string(),
        version: version.to_string(),
    })
}

pub async fn handle_submit_http(
    body: &Value,
    principal: &Principal,
    registry: &RunRegistry,
    rate_limiter: &TenantRateLimiter,
    publish_task: impl FnOnce(String, Value) -> Result<(), String>,
) -> (u16, Value) {
    handle_submit_http_with_runtime(body, principal, registry, rate_limiter, None, publish_task)
        .await
}

pub async fn handle_submit_http_with_runtime(
    body: &Value,
    principal: &Principal,
    registry: &RunRegistry,
    rate_limiter: &TenantRateLimiter,
    resolved: Option<&ResolvedRuntime>,
    publish_task: impl FnOnce(String, Value) -> Result<(), String>,
) -> (u16, Value) {
    match submit_agent_invoke_with_runtime(
        body,
        principal,
        registry,
        rate_limiter,
        resolved,
        publish_task,
    )
    .await
    {
        Ok(out) => (
            202,
            json!({
                "run_id": out.run_id,
                "stream": out.stream,
                "stream_subject": out.stream_subject,
                "control_subject": out.control_subject,
                "protocol": out.protocol,
                "agent": out.agent,
                "version": out.version,
            }),
        ),
        Err(e) => {
            let mut body = json!({ "error": e.message });
            if let (429 | 503, Some(ms)) = (e.status, e.retry_after_ms) {
                body["retry_after_ms"] = json!(ms);
            }
            (e.status, body)
        }
    }
}

/// Collects stream frames during `open_stream_bridge` (injectable subscribe).
#[derive(Default)]
pub struct FrameSink {
    frames: Vec<Value>,
}

impl FrameSink {
    pub fn push(&mut self, frame: Value) {
        self.frames.push(frame);
    }

    fn into_frames(self) -> Vec<Value> {
        self.frames
    }
}

#[derive(Debug, Clone)]
pub struct StreamBridge {
    pub run_id: String,
    pub subject: String,
}

/// Authorize principal → exact `aura.stream.<run_id>` → deliver frames via `subscribe`.
/// On terminal frame, optionally `release` inflight (Node openStreamBridge parity).
pub async fn open_stream_bridge(
    run_id: &str,
    principal: &Principal,
    registry: &RunRegistry,
    rate_limiter: Option<&TenantRateLimiter>,
    subscribe: impl FnOnce(String, &mut FrameSink),
) -> Result<(StreamBridge, Vec<Value>), GatewayError> {
    registry.authorize(run_id, principal)?;
    let subject = assert_exact_stream_subject(&build_stream_subject(run_id)?, run_id)?;
    let tenant_id = registry.tenant_of(run_id);
    let mut sink = FrameSink::default();
    subscribe(subject.clone(), &mut sink);
    let frames = sink.into_frames();

    if let (Some(rl), Some(tid)) = (rate_limiter, tenant_id) {
        let mut released = false;
        for frame in &frames {
            if !released && is_terminal_stream_frame(frame) {
                rl.release(&tid, run_id).await;
                released = true;
            }
        }
    }

    Ok((
        StreamBridge {
            run_id: run_id.to_string(),
            subject,
        },
        frames,
    ))
}

pub fn authorize_ws(
    run_id: &str,
    principal: &Principal,
    registry: &RunRegistry,
) -> Result<String, GatewayError> {
    registry.authorize(run_id, principal)?;
    assert_exact_stream_subject(&build_stream_subject(run_id)?, run_id)
}

pub fn format_sse_frame(frame: &Value) -> String {
    let payload = serde_json::to_string(frame).unwrap_or_else(|_| "{}".into());
    format!("data: {payload}\n\n")
}

/// Stream frame(s) → AG-UI SSE `data:` lines (B+ passthrough · legacy translate).
pub fn format_sse_ag_ui_from_aura(frame: &Value) -> Vec<String> {
    normalize_stream_to_ag_ui(frame)
        .iter()
        .map(format_sse_frame)
        .collect()
}

/// Authorize + normalize control uplink for `aura.control.<run_id>`.
pub fn prepare_control_uplink(
    run_id: &str,
    principal: &Principal,
    registry: &RunRegistry,
    body: &Value,
) -> Result<(String, Value), GatewayError> {
    registry.authorize(run_id, principal)?;
    let subject = assert_exact_control_subject(&build_control_subject(run_id)?, run_id)?;
    let payload = normalize_control_uplink(body).map_err(|e| GatewayError::bad(e, 400))?;
    Ok((subject, payload))
}

/// `publish(subject, message)` must wait for the stream's ack on `aura.events.*`: a decision that was
/// not recorded is not passed on.
pub async fn handle_control_http(
    run_id: &str,
    principal: &Principal,
    registry: &RunRegistry,
    body: &Value,
    mut publish: impl FnMut(String, Value) -> Result<(), String>,
    rate_limiter: Option<&TenantRateLimiter>,
    signer: Option<&ApprovalSigner>,
) -> (u16, Value) {
    let (subject, mut payload) = match prepare_control_uplink(run_id, principal, registry, body) {
        Ok(v) => v,
        Err(e) => return (e.status, json!({ "error": e.message })),
    };
    let decision = if payload["type"] == "hitl.resume" {
        match decide(registry, signer, run_id, principal, &payload, chrono::Utc::now().timestamp_millis()) {
            Ok(d) => Some(d),
            Err(e) => return (e.status, json!({ "error": e.message })),
        }
    } else {
        None
    };
    let sent = match &decision {
        Some(d) => {
            payload = d.payload.clone();
            d.event
                .clone()
                .map_or(Ok(()), |e| publish(EVENT_HITL_DECIDED.into(), e))
                .and_then(|()| publish(subject.clone(), payload.clone()))
        }
        None => publish(subject.clone(), payload.clone()),
    };
    if let Err(e) = sent {
        if let Some(d) = decision {
            d.undo(registry, run_id);
        }
        return (500, json!({ "error": e }));
    }
    if payload["type"] == "cancel" {
        if let (Some(rl), Some(tid)) = (rate_limiter, registry.tenant_of(run_id)) {
            rl.release(&tid, run_id).await;
        }
    }
    // The proof is for the agent, not for the browser.
    if let Some(o) = payload.as_object_mut() {
        o.remove("approval");
    }
    (202, json!({ "ok": true, "subject": subject, "control": payload }))
}

#[derive(Debug)]
pub struct SseHttpResult {
    pub status: u16,
    pub content_type: &'static str,
    pub frames: Vec<String>,
    pub body: Option<Value>,
}

pub async fn handle_sse_http(
    run_id: &str,
    principal: &Principal,
    registry: &RunRegistry,
    rate_limiter: Option<&TenantRateLimiter>,
    subscribe: impl FnOnce(String, &mut FrameSink),
) -> SseHttpResult {
    match open_stream_bridge(run_id, principal, registry, rate_limiter, subscribe).await {
        Ok((_bridge, frames)) => SseHttpResult {
            status: 200,
            content_type: "text/event-stream",
            frames: frames
                .iter()
                .flat_map(format_sse_ag_ui_from_aura)
                .collect(),
            body: None,
        },
        Err(e) => SseHttpResult {
            status: e.status,
            content_type: "application/json",
            frames: vec![],
            body: Some(json!({ "error": e.message })),
        },
    }
}

/// (tenant, run) to release for a done|error event. `None` = the event names no run, or
/// the task-bridge will deliver the task again.
pub fn event_release_target(body: &Value) -> Option<(&str, &str)> {
    if body["will_retry"] == true {
        return None;
    }
    let run_id = body.get("run_id").or_else(|| body.pointer("/payload/run_id"))?;
    Some((body["tenant_id"].as_str()?, run_id.as_str()?))
}

pub async fn release_inflight_from_event(
    subject: &str,
    tenant_id: &str,
    run_id: &str,
    rate_limiter: &TenantRateLimiter,
) -> (bool, bool) {
    if !is_terminal_invoke_event(subject) {
        return (true, false);
    }
    rate_limiter.release(tenant_id, run_id).await
}

/// Startup NATS connect policy — pods may race NATS after sandbox/node restart.
#[derive(Debug, Clone, Copy)]
pub struct NatsConnectPolicy {
    pub max_attempts: u32,
    pub delay_ms: u64,
}

impl Default for NatsConnectPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 30,
            delay_ms: 500,
        }
    }
}

/// Call `connect` up to `policy.max_attempts`, sleeping between failures.
pub async fn connect_with_retry<T, E, F, Fut>(
    policy: NatsConnectPolicy,
    mut connect: F,
) -> Result<T, E>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    let mut attempt = 0u32;
    loop {
        attempt += 1;
        match connect().await {
            Ok(v) => return Ok(v),
            Err(e) if attempt >= policy.max_attempts.max(1) => return Err(e),
            Err(_) => {
                tokio::time::sleep(std::time::Duration::from_millis(policy.delay_ms)).await;
            }
        }
    }
}
