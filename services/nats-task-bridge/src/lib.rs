//! JetStream → Fission Router task bridge (ARCHITECTURE §4.1).
//! Wire-parity with `bridge.js` — agent/mcp async only, no domain handlers.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use async_nats::jetstream::{
    consumer::{pull, Consumer},
    AckKind, Message,
};
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::sync::{Mutex, Semaphore};

pub const DEFAULT_FETCH_TIMEOUT_MS: u64 = 110_000;
/// How long a task may wait for a Function that has not started it (no capacity, pod not up).
pub const DEFAULT_START_WINDOW_MS: u64 = 60_000;
pub const DEFAULT_MAX_INFLIGHT: usize = 32;
pub const DEFAULT_WORKING_INTERVAL_MS: u64 = 10_000;
pub const DEFAULT_MAX_DELIVER: i64 = 5;
pub const DEFAULT_RUNTIME: &str = "nodejs";
pub const DEFAULT_ROUTER_URL: &str = "http://router-internal.fission.svc:8889";
pub const DEFAULT_STREAM: &str = "AURA_TASKS";

pub fn desired_ack_wait_ms(fetch_timeout_ms: u64) -> u64 {
    let fetch = if fetch_timeout_ms > 0 {
        fetch_timeout_ms
    } else {
        110_000
    };
    fetch + 40_000
}

pub const DEFAULT_ACK_WAIT_MS: u64 = 110_000 + 40_000;

#[derive(Debug, Clone)]
pub struct TaskRoute {
    pub nodejs: &'static str,
    pub python: &'static str,
    pub resp_topic: &'static str,
    pub error_topic: &'static str,
}

pub fn task_routes() -> HashMap<&'static str, TaskRoute> {
    HashMap::from([
        (
            "aura.tasks.agent.invoke",
            TaskRoute {
                nodejs: "aura-agent-invoke",
                python: "aura-agent-invoke-py",
                resp_topic: "aura.events.agent.invoke.done",
                error_topic: "aura.events.agent.invoke.error",
            },
        ),
        (
            "aura.tasks.mcp.invoke",
            TaskRoute {
                nodejs: "aura-mcp-invoke",
                python: "aura-mcp-invoke-py",
                resp_topic: "aura.events.mcp.invoke.done",
                error_topic: "aura.events.mcp.invoke.error",
            },
        ),
    ])
}

pub fn task_subjects() -> Vec<&'static str> {
    let mut keys: Vec<_> = task_routes().keys().copied().collect();
    keys.sort_unstable();
    keys
}

fn custom_prefix(subject: &str) -> Option<&'static str> {
    match subject {
        "aura.tasks.agent.invoke" => Some("aura-agent-invoke-"),
        "aura.tasks.mcp.invoke" => Some("aura-mcp-invoke-"),
        _ => None,
    }
}

fn allowed_custom_function(subject: &str, function_name: &str) -> Option<String> {
    let prefix = custom_prefix(subject)?;
    if function_name.len() > 63 || function_name.len() <= prefix.len() {
        return None;
    }
    if !function_name.starts_with(prefix) {
        return None;
    }
    if subject == "aura.tasks.mcp.invoke" && function_name.starts_with("aura-mcp-invoke-rpc-") {
        return None;
    }
    if matches!(
        function_name,
        "aura-agent-invoke-py" | "aura-mcp-invoke-py"
    ) {
        return None;
    }
    let rest = &function_name[prefix.len()..];
    let ok = !rest.is_empty()
        && !rest.starts_with('-')
        && !rest.ends_with('-')
        && rest.chars().enumerate().all(|(i, c)| match c {
            'a'..='z' | '0'..='9' => true,
            '-' => i > 0 && i + 1 < rest.len(),
            _ => false,
        });
    if ok {
        Some(function_name.to_string())
    } else {
        None
    }
}

pub fn parse_runtime(payload: &str) -> String {
    let obj: Value = serde_json::from_str(payload).unwrap_or(Value::Null);
    obj.get("runtime")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_RUNTIME)
        .to_string()
}

pub fn parse_function_name(payload: &str) -> String {
    let obj: Value = serde_json::from_str(payload).unwrap_or(Value::Null);
    obj.get("function")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

pub fn function_for_task(
    subject: &str,
    runtime: Option<&str>,
    function_name: Option<&str>,
) -> Option<String> {
    let routes = task_routes();
    let route = routes.get(subject)?;
    let rt = runtime.unwrap_or(DEFAULT_RUNTIME);
    if rt == "custom" {
        return allowed_custom_function(subject, function_name.unwrap_or(""));
    }
    Some(match rt {
        "python" => route.python.to_string(),
        _ => route.nodejs.to_string(),
    })
}

pub fn topics_for_task(subject: &str) -> Option<(String, String)> {
    task_routes()
        .get(subject)
        .map(|r| (r.resp_topic.to_string(), r.error_topic.to_string()))
}

pub fn router_base(router_url: Option<&str>) -> String {
    let raw = router_url
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_ROUTER_URL);
    raw.trim_end_matches('/').to_string()
}

pub fn ms_to_nanos(ms: u64) -> i64 {
    (ms.max(1) as i64).saturating_mul(1_000_000)
}

#[derive(Debug, Clone)]
pub struct ConsumerConfigParity {
    pub durable_name: String,
    pub filter_subject: String,
    pub ack_wait_ns: i64,
    pub max_deliver: i64,
}

pub fn ensure_task_consumer_config(
    subject: &str,
    durable: &str,
    ack_wait_ms: u64,
    max_deliver: i64,
) -> ConsumerConfigParity {
    ConsumerConfigParity {
        durable_name: durable.into(),
        filter_subject: subject.into(),
        ack_wait_ns: ms_to_nanos(ack_wait_ms),
        max_deliver,
    }
}

/// One call to a Function. Only `NotStarted` may be tried again: the others may have run tools already.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Attempt {
    /// The Function answered, with success or failure.
    Answered { status: u16, body: String },
    /// The request provably never reached the Function.
    NotStarted(String),
    /// No answer, and no way to tell how far it got.
    Unknown(String),
}

/// Set by the Fission router on answers of its own (functionHandler.go, v1.27.0).
const ROUTER_ERROR_HEADER: &str = "x-fission-component";

/// The router says why it could not get an answer (nats-task-bridge.md «실패 분류»).
/// Reasons not listed count as unknown.
pub fn classify_router_error(status: u16, body: &str) -> Attempt {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let (component, reason) = (v["component"].as_str().unwrap_or("?"), v["reason"].as_str().unwrap_or("?"));
    let detail = format!("router {status}: {component}/{reason}");
    match (component, reason) {
        // No pod was assigned, so the request was not forwarded.
        ("executor", "capacity_exceeded" | "specialization_failed" | "executor_unavailable")
        // The connection to the pod was never made.
        | ("function", "connection_refused" | "dial_error") => Attempt::NotStarted(detail),
        _ => Attempt::Unknown(detail),
    }
}

/// W3C `traceparent` from the NATS headers, if well-formed. Relayed as an HTTP header only
/// (agent-observability-phoenix.md §2: bridges relay, they do not make spans).
pub fn traceparent_from(headers: Option<&async_nats::HeaderMap>) -> Option<String> {
    let v = headers?.get(aura_otel::trace::TRACEPARENT_HEADER)?;
    aura_otel::trace::Traceparent::parse(v.as_str()).map(|t| t.header())
}

pub async fn invoke_fission(
    function_name: &str,
    payload: &str,
    router_url: Option<&str>,
    fetch_timeout_ms: u64,
    client: &reqwest::Client,
    traceparent: Option<&str>,
) -> Attempt {
    let url = format!("{}/fission-function/{}", router_base(router_url), function_name);
    let mut req = client.post(&url);
    if let Some(tp) = traceparent {
        req = req
            .header(aura_otel::trace::TRACEPARENT_HEADER, tp)
            .header(aura_otel::trace::AURA_TRACEPARENT_HEADER, tp);
    }
    let sent = req
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .timeout(Duration::from_millis(fetch_timeout_ms.max(1)))
        .body(payload.to_string())
        .send()
        .await;
    let res = match sent {
        Ok(res) => res,
        Err(e) if e.is_connect() => return Attempt::NotStarted(format!("router connection: {e}")),
        Err(e) if e.is_timeout() => return Attempt::Unknown(format!("no answer within {fetch_timeout_ms}ms")),
        Err(e) => return Attempt::Unknown(e.to_string()),
    };
    let status = res.status().as_u16();
    let from_router = res.headers().contains_key(ROUTER_ERROR_HEADER);
    match res.text().await {
        Ok(body) if from_router => classify_router_error(status, &body),
        Ok(body) => Attempt::Answered { status, body },
        Err(e) => Attempt::Unknown(format!("answer cut off: {e}")),
    }
}

/// What to do about one delivery, in this order: publish, store the dead letter, drop the task.
#[derive(Debug, Default)]
pub struct Outcome {
    pub publishes: Vec<(String, Value)>,
    /// (subject, envelope). The task may only be dropped once this is stored.
    pub dead_letter: Option<(String, Value)>,
}

/// Says whose task an event belongs to, so erase can attribute it and the Gateway can release the run.
/// Only the task is trusted for this: what the Function claims is overwritten, or dropped if the task
/// does not say.
fn stamp_owner(task: &str, fields: &[(&str, &str)], event: &mut Value) {
    let task: Value = serde_json::from_str(task).unwrap_or(Value::Null);
    let Some(event) = event.as_object_mut() else { return };
    let set = |into: &mut serde_json::Map<String, Value>, key: &str, path: &str| {
        match task.pointer(path).filter(|v| v.is_string()) {
            Some(v) => into.insert(key.into(), v.clone()),
            None => into.remove(key),
        };
    };
    set(event, "tenant_id", "/principal/tenant_id");
    if let Some(payload) = event.entry("payload").or_insert_with(|| json!({})).as_object_mut() {
        for (key, path) in fields {
            set(payload, key, path);
        }
    }
}

fn done_event(task: &str, mut event: Value) -> Value {
    stamp_owner(task, &[("session_id", "/session_id"), ("run_id", "/run_id")], &mut event);
    event
}

/// Published once per task, when nothing more will be tried: `will_retry` is always false.
fn error_event(task: &str, mut event: Value) -> Value {
    let fields = [("principal_id", "/principal/id"), ("session_id", "/session_id"), ("run_id", "/run_id")];
    stamp_owner(task, &fields, &mut event);
    event["will_retry"] = json!(false);
    event
}

/// Shown to the Chat user, who only sees the run's stream.
const MSG_UNKNOWN: &str = "응답을 받지 못해 결과를 알 수 없습니다. 메일 발송 같은 작업이 이미 처리됐을 수 있으니, 다시 요청하기 전에 확인해 주세요.";
const MSG_NOT_STARTED: &str = "지금은 요청을 실행할 수 없습니다. 잠시 후 다시 시도해 주세요.";

/// `RUN_ERROR` for a Chat run, so that the client stops waiting and the Gateway frees the slot. After a
/// frame of the Function's own that ended the run, the Gateway no longer listens.
fn stream_error(subject: &str, task: &str, code: &str, message: &str) -> Vec<(String, Value)> {
    let task: Value = serde_json::from_str(task).unwrap_or(Value::Null);
    let run_id = task["run_id"].as_str().filter(|r| {
        !r.is_empty() && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    });
    let (Some(run_id), "aura.tasks.agent.invoke", true) = (run_id, subject, task["stream"] != false) else {
        return vec![];
    };
    let mut out = vec![(
        format!("aura.stream.{run_id}"),
        json!({"type": "RUN_ERROR", "message": message, "code": code}),
    )];
    if code == "task_outcome_unknown" {
        // The user was told it failed: a run that is still going should not call further tools.
        out.push((format!("aura.control.{run_id}"), json!({"type": "cancel"})));
    }
    out
}

/// The delivery a task came in.
#[derive(Debug, Clone, Copy)]
pub struct Delivery {
    pub stream_seq: u64,
    pub delivered: i64,
}

/// A task that got no answer: tell everyone, and keep it for `dlq-replay.sh` (dlq-replay.md).
fn no_answer(subject: &str, payload: &str, d: Delivery, function: Option<&str>, attempts: u32, failure: &Attempt) -> Outcome {
    let (code, detail, may_have_run, message) = match failure {
        Attempt::NotStarted(detail) => ("task_not_started", detail.as_str(), false, MSG_NOT_STARTED),
        Attempt::Unknown(detail) => ("task_outcome_unknown", detail.as_str(), true, MSG_UNKNOWN),
        Attempt::Answered { .. } => unreachable!("an answer is not a dead letter"),
    };
    let (_, error_topic) = topics_for_task(subject).unwrap_or_default();
    let mut publishes = stream_error(subject, payload, code, message);
    publishes.push((
        error_topic,
        error_event(payload, json!({
            "ok": false,
            "error": code,
            "detail": detail,
            "function": function,
            "subject": subject,
        })),
    ));
    Outcome { publishes, dead_letter: Some(dead_letter(subject, payload, d, attempts, code, detail, may_have_run)) }
}

fn dead_letter(subject: &str, payload: &str, d: Delivery, attempts: u32, code: &str, detail: &str, may_have_run: bool) -> (String, Value) {
    // As JSON when it is JSON: quoting it could push a large task over the message size limit.
    let original = serde_json::from_str(payload).ok().filter(|v: &Value| !v.is_null()).unwrap_or_else(|| json!(payload));
    let id = original["run_id"].as_str().map_or_else(|| format!("task-{}", d.stream_seq), str::to_string);
    (
        format!("aura.dlq.{}", subject.strip_prefix("aura.").unwrap_or(subject)),
        json!({
            "id": id,
            "src": subject,
            "tries": d.delivered,
            "attempts": attempts,
            "path": "term",
            "error": code,
            "detail": detail,
            "may_have_run": may_have_run,
            "payload": original,
        }),
    )
}

/// Runs a task at most once. A delivery after the first means an earlier one ended without a word
/// (bridge gone, ack lost): starting it again could repeat what it already did.
///
/// `start_window`: how long to keep trying while the Function provably has not started.
pub async fn handle_task_message<F, Fut>(
    subject: &str,
    data: &[u8],
    delivery: Delivery,
    start_window: Duration,
    invoke: F,
) -> Outcome
where
    F: Fn(String, String) -> Fut,
    Fut: std::future::Future<Output = Attempt>,
{
    let payload = match String::from_utf8_lossy(data) {
        s if s.is_empty() => "{}".to_string(),
        s => s.to_string(),
    };
    let function = function_for_task(subject, Some(&parse_runtime(&payload)), Some(&parse_function_name(&payload)));
    let Some((resp_topic, error_topic)) = topics_for_task(subject) else {
        // The consumers only filter known subjects.
        return Outcome {
            dead_letter: Some(dead_letter(subject, &payload, delivery, 0, "unknown_task_subject", "", false)),
            ..Default::default()
        };
    };
    let Some(fn_name) = function else {
        let code = "function_not_allowed";
        let mut publishes = stream_error(subject, &payload, code, code);
        publishes.push((error_topic, error_event(&payload, json!({"ok": false, "error": code, "subject": subject}))));
        let dead_letter = Some(dead_letter(subject, &payload, delivery, 0, code, "", false));
        return Outcome { publishes, dead_letter };
    };
    if delivery.delivered > 1 {
        let failure = Attempt::Unknown("delivered again: an earlier attempt ended without a result".into());
        return no_answer(subject, &payload, delivery, Some(&fn_name), 0, &failure);
    }

    let started = tokio::time::Instant::now();
    let mut pause = Duration::from_secs(1);
    let mut attempts = 0;
    let (status, body) = loop {
        attempts += 1;
        match invoke(fn_name.clone(), payload.clone()).await {
            Attempt::Answered { status, body } => break (status, body),
            Attempt::NotStarted(_) if started.elapsed() + pause <= start_window => {
                tokio::time::sleep(pause).await;
                pause = (pause * 2).min(Duration::from_secs(8));
            }
            failure => return no_answer(subject, &payload, delivery, Some(&fn_name), attempts, &failure),
        }
    };

    let body_obj: Value = serde_json::from_str(&body)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({"ok": false, "error": "invalid_function_json", "raw": body}));
    // The Python functions answer 200 for failures too: the body's type decides.
    let failed = !(200..300).contains(&status)
        || body_obj["error"] == "invalid_function_json"
        || body_obj["type"].as_str().is_some_and(|t| t.ends_with(".error"));
    if !failed {
        return Outcome { publishes: vec![(resp_topic, done_event(&payload, body_obj))], dead_letter: None };
    }
    let error = body_obj.get("error").cloned().unwrap_or_else(|| json!("function_error"));
    let mut publishes = stream_error(subject, &payload, "function_error", error.as_str().unwrap_or("function_error"));
    publishes.push((
        error_topic,
        error_event(&payload, json!({
            "ok": false,
            "error": error,
            "status": status,
            "function": fn_name,
            "body": body_obj,
        })),
    ));
    Outcome { publishes, dead_letter: None }
}

fn durable_for_subject(subject: &str) -> &'static str {
    match subject {
        "aura.tasks.agent.invoke" => "aura_task_bridge_agent",
        "aura.tasks.mcp.invoke" => "aura_task_bridge_mcp",
        _ => "aura_task_bridge",
    }
}

#[derive(Debug, Clone)]
pub struct TaskBridgeConfig {
    pub nats_url: String,
    pub router_url: String,
    pub stream: String,
    pub max_inflight: usize,
    pub fetch_timeout_ms: u64,
    pub start_window_ms: u64,
    pub ack_wait_ms: u64,
    pub max_deliver: i64,
    pub working_interval_ms: u64,
}

const PULL_WAIT: Duration = Duration::from_secs(5);
const DLQ_TRIES: u32 = 5;
const DLQ_REDELIVER: Duration = Duration::from_secs(60);

struct Bridge {
    cfg: TaskBridgeConfig,
    client: async_nats::Client,
    js: async_nats::jetstream::Context,
    http: reqwest::Client,
    /// Tasks this process is working on, by stream sequence.
    active: Mutex<HashSet<u64>>,
}

/// Runs until `shutdown` resolves, then finishes the tasks it has started.
pub async fn run_task_bridge(cfg: TaskBridgeConfig, shutdown: impl std::future::Future<Output = ()>) -> Result<(), String> {
    let client = aura_nats::connect_from_env(&cfg.nats_url).await.map_err(|e| e.to_string())?;
    let js = async_nats::jetstream::new(client.clone());
    let stream = js.get_stream(&cfg.stream).await.map_err(|e| format!("stream {}: {e}", cfg.stream))?;
    let slots = Arc::new(Semaphore::new(cfg.max_inflight.max(1)));
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let bridge = Arc::new(Bridge { client, js, http: reqwest::Client::new(), active: Mutex::default(), cfg });

    let mut loops = tokio::task::JoinSet::new();
    for subject in task_subjects() {
        let durable = durable_for_subject(subject);
        let c = ensure_task_consumer_config(subject, durable, bridge.cfg.ack_wait_ms, bridge.cfg.max_deliver);
        let consumer = stream
            .get_or_create_consumer(
                durable,
                pull::Config {
                    durable_name: Some(c.durable_name),
                    filter_subject: c.filter_subject,
                    ack_policy: async_nats::jetstream::consumer::AckPolicy::Explicit,
                    ack_wait: Duration::from_millis(bridge.cfg.ack_wait_ms),
                    max_deliver: c.max_deliver,
                    ..Default::default()
                },
            )
            .await
            .map_err(|e| e.to_string())?;
        eprintln!("nats-task-bridge: listening on {subject} ({durable})");
        loops.spawn(pull_loop(bridge.clone(), consumer, slots.clone(), stopped.clone()));
    }

    shutdown.await;
    eprintln!("nats-task-bridge: stopping, finishing started tasks");
    let _ = stop.send(true);
    while loops.join_next().await.is_some() {}
    let _ = slots.acquire_many(bridge.cfg.max_inflight.max(1) as u32).await;
    let _ = bridge.client.flush().await;
    Ok(())
}

/// Takes a task only when there is a free slot, so none waits here without a heartbeat. An open pull
/// is never abandoned: a task sent to it would count as delivered.
async fn pull_loop(bridge: Arc<Bridge>, consumer: Consumer<pull::Config>, slots: Arc<Semaphore>, stopped: tokio::sync::watch::Receiver<bool>) {
    while !*stopped.borrow() {
        let Ok(slot) = slots.clone().acquire_owned().await else { return };
        let next = async {
            let mut batch = consumer.batch().max_messages(1).expires(PULL_WAIT).messages().await.map_err(|e| e.to_string())?;
            batch.next().await.transpose().map_err(|e| e.to_string())
        };
        match tokio::time::timeout(PULL_WAIT * 3, next).await {
            Ok(Ok(Some(msg))) => {
                let bridge = bridge.clone();
                tokio::spawn(async move {
                    bridge.process(msg).await;
                    drop(slot);
                });
            }
            Ok(Ok(None)) | Err(_) => {}
            Ok(Err(e)) => {
                eprintln!("nats-task-bridge: pull: {e}");
                drop(slot);
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
}

impl Bridge {
    async fn process(&self, msg: Message) {
        let delivery = match msg.info() {
            Ok(i) => Delivery { stream_seq: i.stream_sequence, delivered: i.delivered },
            Err(e) => return eprintln!("nats-task-bridge: not a JetStream message: {e}"),
        };
        // Our own task again (heartbeats were lost for a while): the one that is running settles it.
        if !self.active.lock().await.insert(delivery.stream_seq) {
            return;
        }
        let heartbeat = async {
            let mut tick = tokio::time::interval(Duration::from_millis(self.cfg.working_interval_ms.max(1)));
            loop {
                tick.tick().await;
                let _ = msg.ack_with(AckKind::Progress).await; // working()
            }
        };
        tokio::select! {
            () = self.work(&msg, delivery) => {}
            () = heartbeat => {}
        }
        self.active.lock().await.remove(&delivery.stream_seq);
    }

    async fn work(&self, msg: &Message, delivery: Delivery) {
        let window = Duration::from_millis(self.cfg.start_window_ms);
        let traceparent = traceparent_from(msg.headers.as_ref());
        let outcome = handle_task_message(&msg.subject, &msg.payload, delivery, window, |function, payload| {
            let traceparent = traceparent.clone();
            async move {
                invoke_fission(&function, &payload, Some(&self.cfg.router_url), self.cfg.fetch_timeout_ms, &self.http, traceparent.as_deref())
                    .await
            }
        })
        .await;
        for (topic, body) in outcome.publishes {
            if let Err(e) = self.client.publish(topic.clone(), Bytes::from(body.to_string())).await {
                eprintln!("nats-task-bridge: publish {topic}: {e}");
            }
        }
        let mut done = AckKind::Ack;
        if let Some((subject, letter)) = outcome.dead_letter {
            eprintln!("nats-task-bridge: task {} -> {subject}: {} {}", letter["id"], letter["error"], letter["detail"]);
            if let Err(e) = self.store_dead_letter(&subject, &letter, delivery.stream_seq).await {
                // Never drop the only copy. Delivered again, it is not run but stored.
                eprintln!("nats-task-bridge: {subject}: {e}; the task stays in {}", self.cfg.stream);
                let _ = msg.ack_with(AckKind::Nak(Some(DLQ_REDELIVER))).await;
                return;
            }
            done = AckKind::Term;
        }
        self.settle(msg, done).await;
    }

    async fn store_dead_letter(&self, subject: &str, letter: &Value, stream_seq: u64) -> Result<(), String> {
        let mut headers = async_nats::HeaderMap::new();
        headers.insert("Nats-Msg-Id", format!("dlq:{}:{stream_seq}", self.cfg.stream).as_str());
        let mut last = String::new();
        for i in 0..DLQ_TRIES {
            if i > 0 {
                tokio::time::sleep(Duration::from_secs(1 << (i - 1))).await;
            }
            let stored = async {
                let ack = self.js.publish_with_headers(subject.to_string(), headers.clone(), letter.to_string().into()).await;
                ack.map_err(|e| e.to_string())?.await.map_err(|e| e.to_string())
            };
            match tokio::time::timeout(Duration::from_secs(5), stored).await {
                Ok(Ok(_)) => return Ok(()),
                Ok(Err(e)) => last = e,
                Err(_) => last = "timeout".into(),
            }
        }
        Err(last)
    }

    /// Waits for the server's word: a lost ack would bring the task back as a failure.
    async fn settle(&self, msg: &Message, kind: AckKind) {
        let Some(reply) = msg.reply.clone() else { return };
        for _ in 0..3 {
            match self.client.request(reply.clone(), kind.into()).await {
                Ok(_) => return,
                Err(e) => eprintln!("nats-task-bridge: ack: {e}"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TP: &str = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

    /// One HTTP request; yields its `traceparent` and `x-aura-traceparent` headers.
    async fn one_shot_server() -> (String, tokio::task::JoinHandle<(Option<String>, Option<String>)>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let seen = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            sock.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}").await.unwrap();
            let header = |name: &str| req.lines().find_map(|l| l.strip_prefix(name).map(str::to_string));
            (header("traceparent: "), header("x-aura-traceparent: "))
        });
        (url, seen)
    }

    #[test]
    fn traceparent_is_read_from_nats_headers_only_when_valid() {
        let mut h = async_nats::HeaderMap::new();
        h.insert("traceparent", TP);
        assert_eq!(traceparent_from(Some(&h)).as_deref(), Some(TP));
        let mut bad = async_nats::HeaderMap::new();
        bad.insert("traceparent", "00-zz-01");
        assert_eq!(traceparent_from(Some(&bad)), None);
        assert_eq!(traceparent_from(None), None);
    }

    #[tokio::test]
    async fn traceparent_reaches_the_router_request() {
        let (url, seen) = one_shot_server().await;
        let a = invoke_fission("aura-agent-invoke", "{}", Some(&url), 2000, &reqwest::Client::new(), Some(TP)).await;
        assert!(matches!(a, Attempt::Answered { status: 200, .. }), "{a:?}");
        let (tp, aura_tp) = seen.await.unwrap();
        assert_eq!(tp.as_deref(), Some(TP));
        assert_eq!(aura_tp.as_deref(), Some(TP));
    }

    #[test]
    fn mapping_and_ack_wait_parity() {
        assert_eq!(
            task_subjects(),
            vec!["aura.tasks.agent.invoke", "aura.tasks.mcp.invoke"]
        );
        assert_eq!(
            function_for_task("aura.tasks.agent.invoke", Some("nodejs"), None).as_deref(),
            Some("aura-agent-invoke")
        );
        assert_eq!(
            function_for_task("aura.tasks.agent.invoke", Some("python"), None).as_deref(),
            Some("aura-agent-invoke-py")
        );
        assert_eq!(
            function_for_task("aura.tasks.mcp.invoke", Some("python"), None).as_deref(),
            Some("aura-mcp-invoke-py")
        );
        assert_eq!(
            function_for_task(
                "aura.tasks.agent.invoke",
                Some("custom"),
                Some("aura-agent-invoke-demo")
            )
            .as_deref(),
            Some("aura-agent-invoke-demo")
        );
        assert_eq!(
            function_for_task(
                "aura.tasks.mcp.invoke",
                Some("custom"),
                Some("aura-mcp-invoke-rpc-demo")
            ),
            None
        );
        assert_eq!(
            function_for_task(
                "aura.tasks.agent.invoke",
                Some("custom"),
                Some("aura-agent-invoke-py")
            ),
            None
        );
        assert_eq!(parse_runtime(r#"{"runtime":"python"}"#), "python");
        assert_eq!(parse_runtime("{}"), "nodejs");
        let (resp, _) = topics_for_task("aura.tasks.agent.invoke").unwrap();
        assert_eq!(resp, "aura.events.agent.invoke.done");
        assert_eq!(desired_ack_wait_ms(110_000), 150_000);
        assert_eq!(DEFAULT_ACK_WAIT_MS, 150_000);
        const _: () = assert!(DEFAULT_MAX_INFLIGHT >= 16 && DEFAULT_MAX_INFLIGHT <= 32);
        const _: () = assert!(DEFAULT_WORKING_INTERVAL_MS == 10_000);
        const _: () = assert!(DEFAULT_MAX_DELIVER == 5);
        let cfg = ensure_task_consumer_config(
            "aura.tasks.agent.invoke",
            "aura_task_bridge_agent",
            DEFAULT_ACK_WAIT_MS,
            DEFAULT_MAX_DELIVER,
        );
        assert_eq!(cfg.ack_wait_ns, ms_to_nanos(150_000));
        assert_eq!(cfg.max_deliver, 5);
    }

    const AGENT: &str = "aura.tasks.agent.invoke";
    const AGENT_ERROR: &str = "aura.events.agent.invoke.error";
    const OWNED: &[u8] = br#"{"runtime":"python","run_id":"r1","session_id":"s1","principal":{"id":"alice","tenant_id":"t1"}}"#;
    const FIRST: Delivery = Delivery { stream_seq: 7, delivered: 1 };

    /// Plays `script`, one entry per call; the last one repeats. Returns the outcome and the number of calls.
    async fn play(subject: &str, data: &[u8], delivery: Delivery, script: &[Attempt]) -> (Outcome, usize) {
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let out = handle_task_message(subject, data, delivery, Duration::from_secs(60), |_f, _p| {
            let n = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let a = script[n.min(script.len() - 1)].clone();
            async move { a }
        })
        .await;
        (out, calls.into_inner())
    }

    fn answer(status: u16, body: &str) -> Attempt {
        Attempt::Answered { status, body: body.into() }
    }

    fn event<'a>(out: &'a Outcome, topic: &str) -> &'a Value {
        let found: Vec<_> = out.publishes.iter().filter(|(t, _)| t == topic).collect();
        assert_eq!(found.len(), 1, "{topic} in {:?}", out.publishes);
        &found[0].1
    }

    fn assert_owned(e: &Value) {
        assert_eq!(e["tenant_id"], "t1");
        assert_eq!(e["payload"], json!({"principal_id": "alice", "session_id": "s1", "run_id": "r1"}));
    }

    /// Bodies as written by the router, fission v1.27.0 pkg/router/functionHandler.go.
    #[test]
    fn only_failures_before_the_function_count_as_not_started() {
        let of = |component: &str, reason: &str| {
            classify_router_error(500, &json!({"component": component, "reason": reason, "requestId": "x"}).to_string())
        };
        for (c, r) in [
            ("executor", "capacity_exceeded"),
            ("executor", "specialization_failed"),
            ("executor", "executor_unavailable"),
            ("function", "connection_refused"),
            ("function", "dial_error"),
        ] {
            assert!(matches!(of(c, r), Attempt::NotStarted(_)), "{c}/{r}");
        }
        for (c, r) in [
            ("function", "function_error"),
            ("timeout", "function_timeout"),
            ("router", "client_disconnect"),
            ("executor", "something_new"),
        ] {
            assert!(matches!(of(c, r), Attempt::Unknown(_)), "{c}/{r}");
        }
        assert!(matches!(classify_router_error(429, "plain text"), Attempt::Unknown(_)));
    }

    #[tokio::test(start_paused = true)]
    async fn an_unknown_result_is_not_run_again() {
        let (out, calls) = play(AGENT, OWNED, FIRST, &[Attempt::Unknown("no answer within 110000ms".into())]).await;
        assert_eq!(calls, 1);
        let e = event(&out, AGENT_ERROR);
        assert_eq!((&e["error"], &e["will_retry"]), (&json!("task_outcome_unknown"), &json!(false)));
        assert_owned(e);
        assert_eq!(event(&out, "aura.stream.r1")["type"], "RUN_ERROR");
        assert_eq!(event(&out, "aura.control.r1"), &json!({"type": "cancel"}));
        let (subject, letter) = out.dead_letter.as_ref().unwrap();
        assert_eq!(subject, "aura.dlq.tasks.agent.invoke");
        assert_eq!((&letter["may_have_run"], &letter["attempts"]), (&json!(true), &json!(1)));
    }

    /// The bridge died or its ack was lost: the first delivery may have done everything already.
    #[tokio::test]
    async fn a_second_delivery_is_not_run() {
        let again = Delivery { delivered: 2, ..FIRST };
        let (out, calls) = play(AGENT, OWNED, again, &[answer(200, "{}")]).await;
        assert_eq!(calls, 0);
        assert_eq!(event(&out, AGENT_ERROR)["error"], "task_outcome_unknown");
        let letter = &out.dead_letter.unwrap().1;
        assert_eq!((&letter["may_have_run"], &letter["tries"]), (&json!(true), &json!(2)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_task_that_never_started_is_tried_again() {
        let full = Attempt::NotStarted("router 429: executor/capacity_exceeded".into());
        let (out, calls) = play(AGENT, OWNED, FIRST, &[full.clone(), full.clone(), answer(200, r#"{"ok":true}"#)]).await;
        assert_eq!(calls, 3);
        assert_eq!(out.publishes.len(), 1, "no failure is reported in between");
        event(&out, "aura.events.agent.invoke.done");
        assert!(out.dead_letter.is_none());

        // Not started, then lost: that is where it stops.
        let (out, calls) = play(AGENT, OWNED, FIRST, &[full.clone(), Attempt::Unknown("x".into())]).await;
        assert_eq!(calls, 2);
        assert_eq!(out.dead_letter.unwrap().1["may_have_run"], true);

        let before = tokio::time::Instant::now();
        let (out, calls) = play(AGENT, OWNED, FIRST, &[full]).await;
        assert!(calls > 5 && before.elapsed() <= Duration::from_secs(60), "{calls} calls");
        assert_eq!(event(&out, AGENT_ERROR)["error"], "task_not_started");
        assert_eq!(event(&out, "aura.stream.r1")["message"], MSG_NOT_STARTED);
        assert!(!out.publishes.iter().any(|(t, _)| t.starts_with("aura.control.")));
        let letter = out.dead_letter.unwrap().1;
        assert_eq!((&letter["may_have_run"], &letter["attempts"]), (&json!(false), &json!(calls)));
    }

    /// Read by services/ops/dlq-replay (src, payload) and services/compliance (owner inside payload).
    #[tokio::test]
    async fn dead_letters_carry_the_original() {
        let gone = [Attempt::Unknown("x".into())];
        let letter = play(AGENT, OWNED, FIRST, &gone).await.0.dead_letter.unwrap().1;
        assert_eq!((&letter["id"], &letter["src"], &letter["path"]), (&json!("r1"), &json!(AGENT), &json!("term")));
        assert_eq!(letter["payload"], serde_json::from_slice::<Value>(OWNED).unwrap());
        for raw in ["not json", "null"] {
            let letter = play(AGENT, raw.as_bytes(), FIRST, &gone).await.0.dead_letter.unwrap().1;
            assert_eq!((&letter["id"], &letter["payload"]), (&json!("task-7"), &json!(raw)));
        }
    }

    #[tokio::test]
    async fn a_refused_function_is_a_dead_letter() {
        let refused = br#"{"runtime":"custom","function":"nope","run_id":"r1","session_id":"s1","principal":{"id":"alice","tenant_id":"t1"}}"#;
        let (out, calls) = play(AGENT, refused, FIRST, &[answer(200, "{}")]).await;
        assert_eq!(calls, 0);
        let e = event(&out, AGENT_ERROR);
        assert_eq!(e["error"], "function_not_allowed");
        assert_owned(e);
        assert_eq!(out.dead_letter.unwrap().1["may_have_run"], false);
    }

    /// An answer is final, also a failure: the Function ran and said so.
    #[tokio::test]
    async fn an_answered_failure_is_reported_once_and_not_a_dead_letter() {
        for (status, body) in [
            (500, r#"{"error":"x","tenant_id":"other"}"#),
            (429, r#"{"error":"x"}"#),
            (200, r#"{"type":"agent.invoke.error","ok":false,"error":"x"}"#),
            (200, "not json"),
            (200, "[1]"),
        ] {
            let (out, calls) = play(AGENT, OWNED, FIRST, &[answer(status, body)]).await;
            assert_eq!(calls, 1, "{body}");
            assert!(out.dead_letter.is_none(), "{body}");
            let e = event(&out, AGENT_ERROR);
            assert_eq!((&e["status"], &e["will_retry"]), (&json!(status), &json!(false)));
            assert_owned(e);
            assert_eq!(event(&out, "aura.stream.r1")["message"], e["error"]);
        }
    }

    #[tokio::test]
    async fn only_chat_runs_get_a_stream_frame() {
        let gone = [Attempt::Unknown("x".into())];
        for (subject, data) in [
            ("aura.tasks.mcp.invoke", r#"{"run_id":"r1"}"#),
            (AGENT, r#"{"run_id":"r1","stream":false}"#),
            (AGENT, r#"{"run_id":"a.>"}"#),
            (AGENT, r#"{}"#),
        ] {
            let (out, _) = play(subject, data.as_bytes(), FIRST, &gone).await;
            assert_eq!(out.publishes.len(), 1, "{data}");
            assert!(out.publishes[0].0.ends_with(".invoke.error"));
        }
    }

    #[tokio::test]
    async fn an_ownerless_task_gets_no_made_up_owner() {
        let (out, _) = play(AGENT, b"not json", FIRST, &[Attempt::Unknown("x".into())]).await;
        let e = event(&out, AGENT_ERROR);
        assert!(e.get("tenant_id").is_none());
        assert_eq!(e["payload"], json!({}));
    }

    /// The Python functions leave the owner out, and the answer text is in these events.
    #[tokio::test]
    async fn answers_say_whose_task_it_was() {
        let done = "aura.events.agent.invoke.done";
        let (out, _) = play(AGENT, OWNED, FIRST, &[answer(200, r#"{"type":"agent.invoke.done","ok":true,"output":{"text":"hi"}}"#)]).await;
        let e = event(&out, done);
        assert_eq!(e["tenant_id"], "t1");
        assert_eq!(e["payload"], json!({"session_id": "s1", "run_id": "r1"}));
        assert_eq!(e["output"]["text"], "hi");

        // The task wins over what the Function says; the rest of its payload stays.
        let (out, _) = play(AGENT, OWNED, FIRST, &[answer(200, r#"{"tenant_id":"other","payload":{"session_id":"s2","output":{"text":"hi"}}}"#)]).await;
        let e = event(&out, done);
        assert_eq!(e["tenant_id"], "t1");
        assert_eq!(e["payload"], json!({"session_id": "s1", "run_id": "r1", "output": {"text": "hi"}}));
    }
}
