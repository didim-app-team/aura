//! memory_capture — topic LTM pipeline (summarize → triple → persist → embed).
//! PG writes go through persist/store/graph modules; no SQL in this file.
//! Contract: deploy/docs/memory-capture-topic-ltm.md

use crate::chat_history::{chat_messages_from_turns, ChatTurnMessage};
use crate::embed::{embed_captured, Embedder, GatewayEmbedder};
use crate::facts::{known_facts, said_by_user, Scope};
use crate::persist::{check_turn, persist_capture_result, PersistCaptureInput};
use crate::sqlx_client::open_pg_client;
use crate::store::{with_tenant_tx, PgClient, StoreError};
use crate::summarizer::{
    with_facts,
    transcript_from_payload, LlmGatewaySummarizer, LlmSummary, Summarizer, SummarizerError, TurnTranscript,
};
use crate::topic_summaries::{
    should_skip_turn, TopicSummaryRow, LIST_TOPICS_BY_SESSION_SQL,
};
use aura_envelope::{Envelope, EnvelopeError};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::str;
use uuid::Uuid;

pub const TASK_SUBJECT: &str = "aura.tasks.memory.capture";
pub const DONE_SUBJECT: &str = "aura.events.memory.capture.done";
pub const ERROR_SUBJECT: &str = "aura.events.memory.capture.error";

const EMBED_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Topic count above which title-only / embedding Top-N should be used (lab default).
pub const TOPIC_CANDIDATE_TOP_N_THRESHOLD: usize = 12;
pub const TOPIC_CANDIDATE_TOP_N: usize = 8;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CaptureError {
    #[error("envelope: {0}")]
    Envelope(#[from] EnvelopeError),
    #[error("text_required")]
    TextRequired,
    #[error("tenant_id_required")]
    TenantIdRequired,
    #[error("invalid_candidate_memory_type")]
    InvalidCandidateMemoryType,
    #[error("turn_already_processed")]
    TurnAlreadyProcessed,
    #[error("tenant_id_invalid")]
    TenantIdInvalid,
    #[error("session_owner_mismatch")]
    SessionOwnerMismatch,
    /// The user had this conversation erased after the turn.
    #[error("session_erased")]
    SessionErased,
    #[error("persist_failed:{0}")]
    PersistFailed(String),
    /// The database refuses this turn as it is.
    #[error("persist_rejected:{0}")]
    PersistRejected(String),
    #[error("llm_unavailable:{0}")]
    LlmUnavailable(String),
}

/// What the worker does with a capture that failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// Try again.
    Temporary,
    /// Trying again is useless, but someone may want to look and repair: DLQ.
    Permanent,
    /// Malformed, or must not be kept anywhere.
    Discard,
}

impl CaptureError {
    pub fn failure(&self) -> Failure {
        match self {
            Self::PersistFailed(_) | Self::LlmUnavailable(_) => Failure::Temporary,
            Self::PersistRejected(_) => Failure::Permanent,
            Self::Envelope(_)
            | Self::TextRequired
            | Self::TenantIdRequired
            | Self::TenantIdInvalid
            | Self::InvalidCandidateMemoryType
            | Self::TurnAlreadyProcessed
            | Self::SessionOwnerMismatch
            | Self::SessionErased => Failure::Discard,
        }
    }
}

impl From<StoreError> for CaptureError {
    fn from(e: StoreError) -> Self {
        match e {
            StoreError::TenantIdRequired => Self::TenantIdRequired,
            StoreError::SessionOwnerMismatch => Self::SessionOwnerMismatch,
            StoreError::TurnAlreadyStored => Self::TurnAlreadyProcessed,
            // Raised by the trigger memory_guard_erased_session.
            StoreError::DataRejected(s) if s.contains("session_erased") => Self::SessionErased,
            StoreError::QueryFailed(_) => Self::PersistFailed(e.to_string()),
            e => Self::PersistRejected(e.to_string()),
        }
    }
}

/// Heuristic legacy extract — maps into short_term/episodic for tests; prefer `plan_topic_ltm`.
pub fn extract_candidates(text: &str) -> Vec<Value> {
    extract_candidates_with_kind(text, None)
}

pub fn extract_candidates_with_kind(text: &str, kind: Option<&str>) -> Vec<Value> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return vec![];
    }
    let memory_type = if kind == Some("episodic") {
        "episodic"
    } else {
        "short_term"
    };
    vec![json!({
        "memory_type": memory_type,
        "content": trimmed
    })]
}

pub fn plan_embed(memory_type: &str) -> Value {
    if memory_type == "short_term" {
        return json!({
            "status": "skipped_short_term",
            "memory_type": "short_term"
        });
    }
    json!({
        "status": "accepted",
        "memory_type": memory_type,
        "via": "llm_gateway"
    })
}

pub fn plan_store(memory_type: &str) -> Value {
    crate::store::plan_store_status(memory_type)
}

/// Deterministic topic route+summarize (lab / offline · LLM fallback).
pub fn route_and_summarize(
    existing: &[Value],
    recent_text: &str,
    session_id: &str,
    turn_id: Option<&str>,
) -> Result<TopicSummaryRow, CaptureError> {
    route_and_summarize_titled(existing, recent_text, None, session_id, turn_id)
}

/// Same as [`route_and_summarize`]; a new topic's title comes from `title_hint` (the question)
/// when given, so a question+answer summary still gets a question-shaped title.
pub fn route_and_summarize_titled(
    existing: &[Value],
    recent_text: &str,
    title_hint: Option<&str>,
    session_id: &str,
    turn_id: Option<&str>,
) -> Result<TopicSummaryRow, CaptureError> {
    let trimmed = recent_text.trim();
    let title_src = title_hint
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(trimmed);
    if trimmed.is_empty() {
        return Err(CaptureError::TextRequired);
    }

    // Match existing topic by title substring or summary overlap (simple).
    for ex in existing {
        let title = ex
            .get("topic_title")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let summary = ex
            .get("summary_text")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let topic_id = ex
            .get("topic_id")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if topic_id.is_empty() {
            continue;
        }
        let last = ex
            .get("last_processed_turn_id")
            .and_then(|v| v.as_str());
        if should_skip_turn(last, turn_id) {
            return Err(CaptureError::TurnAlreadyProcessed);
        }
        let hay = format!("{title} {summary}").to_lowercase();
        let needle = title.to_lowercase();
        let overlap = !needle.is_empty()
            && (trimmed.to_lowercase().contains(&needle)
                || hay
                    .split_whitespace()
                    .take(3)
                    .any(|w| w.len() > 3 && trimmed.to_lowercase().contains(w)));
        if overlap {
            let prev_count = ex.get("turn_count").and_then(|v| v.as_i64()).unwrap_or(0);
            let merged = if summary.is_empty() {
                trimmed.to_string()
            } else {
                format!("{summary}\n{trimmed}")
            };
            // Compaction: keep last ~2k chars
            let n = merged.chars().count();
            let compacted = if n > 2000 {
                merged.chars().skip(n - 2000).collect()
            } else {
                merged
            };
            return Ok(TopicSummaryRow {
                topic_id: topic_id.to_string(),
                session_id: session_id.to_string(),
                topic_title: if title.is_empty() {
                    title_from_text(title_src)
                } else {
                    title.to_string()
                },
                summary_text: compacted,
                turn_count: prev_count + 1,
                last_processed_turn_id: turn_id.map(|s| s.to_string()),
                episodic_item_id: ex
                    .get("episodic_item_id")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
            });
        }
    }

    Ok(TopicSummaryRow {
        topic_id: Uuid::now_v7().to_string(),
        session_id: session_id.to_string(),
        topic_title: title_from_text(title_src),
        summary_text: trimmed.to_string(),
        turn_count: 1,
        last_processed_turn_id: turn_id.map(|s| s.to_string()),
        episodic_item_id: None,
    })
}

fn title_from_text(text: &str) -> String {
    let t = text.trim();
    let end = t
        .char_indices()
        .nth(48)
        .map(|(i, _)| i)
        .unwrap_or(t.len());
    let mut title = t[..end].to_string();
    if end < t.len() {
        title.push('…');
    }
    if title.is_empty() {
        "topic".into()
    } else {
        title
    }
}

/// Schema-less triple extract (deterministic lab). Prefer structured `triples` in payload.
pub fn extract_triples(summary: &str, topic_id: &str, session_id: &str) -> Vec<Value> {
    let g = crate::graph::extract_entities(summary);
    if !g.edges.is_empty() {
        return g
            .edges
            .iter()
            .map(|e| {
                json!({
                    "subject": e.source_name,
                    "subject_type": e.source_type,
                    "predicate": e.relation_type,
                    "object": e.target_name,
                    "object_type": e.target_type,
                    "metadata": {
                        "topic_id": topic_id,
                        "session_id": session_id
                    }
                })
            })
            .collect();
    }
    // Fallback: single soft fact about the topic summary head
    let head = summary.lines().next().unwrap_or(summary).trim();
    if head.is_empty() {
        return vec![];
    }
    vec![json!({
        "subject": "Session",
        "subject_type": "Context",
        "predicate": "notes",
        "object": title_from_text(head),
        "object_type": "Fact",
        "metadata": {
            "topic_id": topic_id,
            "session_id": session_id
        }
    })]
}

/// Build items for persist from a topic summary row.
pub fn items_from_topic(topic: &TopicSummaryRow) -> Vec<Value> {
    let snap = format!("{}: {}", topic.topic_title, topic.summary_text);
    // Char-based (not byte) cut: summaries are Korean and LLM-written.
    let snap_trim = if snap.chars().count() > 280 {
        format!("{}…", snap.chars().take(277).collect::<String>())
    } else {
        snap
    };
    let epi_id = topic
        .episodic_item_id
        .clone()
        .unwrap_or_else(|| Uuid::now_v7().to_string());
    vec![
        json!({
            "id": Uuid::now_v7().to_string(),
            "memory_type": "short_term",
            "content": snap_trim,
            "session_id": topic.session_id,
            "metadata": {"topic_id": topic.topic_id}
        }),
        json!({
            "id": epi_id,
            "memory_type": "episodic",
            "content": topic.summary_text,
            "session_id": topic.session_id,
            "metadata": {"topic_id": topic.topic_id}
        }),
    ]
}

pub fn select_topic_candidates(existing: &[Value]) -> Vec<Value> {
    if existing.len() <= TOPIC_CANDIDATE_TOP_N_THRESHOLD {
        return existing.to_vec();
    }
    existing.iter().take(TOPIC_CANDIDATE_TOP_N).cloned().collect()
}

pub fn build_capture_done_envelope(
    tenant_id: &str,
    topic: Value,
    items: Vec<Value>,
    triples: Vec<Value>,
    graph: Value,
    embedded: Vec<Value>,
) -> Result<Envelope, CaptureError> {
    if tenant_id.trim().is_empty() {
        return Err(CaptureError::TenantIdRequired);
    }
    for it in &items {
        let mt = it.get("memory_type").and_then(|v| v.as_str()).unwrap_or("");
        if !matches!(
            mt,
            "short_term" | "episodic" | "long_term" | "semantic"
        ) {
            return Err(CaptureError::InvalidCandidateMemoryType);
        }
    }
    let env = Envelope::new(
        "memory.capture.done",
        tenant_id,
        json!({
            "topic": topic,
            "items": items,
            "triples": triples,
            "graph": graph,
            "embedded": embedded,
            // legacy aliases for older gates
            "candidates": items,
            "stored": items.iter().map(|i| plan_store(
                i.get("memory_type").and_then(|v| v.as_str()).unwrap_or("episodic")
            )).collect::<Vec<_>>(),
        }),
    );
    env.validate()?;
    Ok(env)
}

#[derive(Debug, Clone)]
pub struct CapturePlan {
    pub topic: TopicSummaryRow,
    pub items: Vec<Value>,
    pub triples: Vec<Value>,
}

/// Offline plan: route → triples → items (no PG).
pub fn handle_capture(tenant_id: &str, text: &str) -> Result<Envelope, CaptureError> {
    let plan = plan_capture_ltm(tenant_id, text, "session", None, &[], None)?;
    let embedded: Vec<Value> = plan
        .items
        .iter()
        .map(|i| {
            plan_embed(
                i.get("memory_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("episodic"),
            )
        })
        .collect();
    build_capture_done_envelope(
        tenant_id,
        plan.topic.to_value(),
        plan.items,
        plan.triples,
        json!({"status": "planned", "triple_count": plan.topic.turn_count}),
        embedded,
    )
}

pub fn plan_capture_ltm(
    tenant_id: &str,
    text: &str,
    session_id: &str,
    turn_id: Option<&str>,
    existing_summaries: &[Value],
    triples_override: Option<Vec<Value>>,
) -> Result<CapturePlan, CaptureError> {
    let t = TurnTranscript {
        question: text.to_string(),
        ..Default::default()
    };
    plan_capture_turn(tenant_id, &t, session_id, turn_id, existing_summaries, triples_override, None)
}

/// Which summarizer produced the plan (capture done envelope `summarizer`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SummarizerUsed {
    Llm,
    Fallback,
}

impl SummarizerUsed {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Llm => "llm",
            Self::Fallback => "fallback",
        }
    }
}

/// LLM route result → topic row (known candidate continues; otherwise a new topic).
fn topic_from_llm(
    s: LlmSummary,
    candidates: &[Value],
    session_id: &str,
    turn_id: Option<&str>,
) -> TopicSummaryRow {
    let hit = s.topic_id.as_deref().and_then(|id| {
        candidates
            .iter()
            .find(|c| c.get("topic_id").and_then(|v| v.as_str()) == Some(id))
    });
    match hit {
        Some(c) => TopicSummaryRow {
            topic_id: s.topic_id.clone().unwrap_or_default(),
            session_id: session_id.to_string(),
            topic_title: s.title,
            summary_text: s.summary,
            turn_count: c.get("turn_count").and_then(|v| v.as_i64()).unwrap_or(0) + 1,
            last_processed_turn_id: turn_id.map(str::to_string),
            episodic_item_id: c
                .get("episodic_item_id")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        },
        None => TopicSummaryRow {
            topic_id: Uuid::now_v7().to_string(),
            session_id: session_id.to_string(),
            topic_title: s.title,
            summary_text: s.summary,
            turn_count: 1,
            last_processed_turn_id: turn_id.map(str::to_string),
            episodic_item_id: None,
        },
    }
}

/// Turn transcript → topic + items + triples. LLM when `summarizer` is given and answers;
/// otherwise (or on any error) the deterministic route over the same transcript.
pub fn plan_capture_turn(
    tenant_id: &str,
    transcript: &TurnTranscript,
    session_id: &str,
    turn_id: Option<&str>,
    existing_summaries: &[Value],
    triples_override: Option<Vec<Value>>,
    summarizer: Option<&dyn Summarizer>,
) -> Result<CapturePlan, CaptureError> {
    plan_capture_turn_used(
        tenant_id,
        transcript,
        session_id,
        turn_id,
        existing_summaries,
        triples_override,
        &[],
        summarizer,
        false,
    )
    .map(|(p, _)| p)
}

/// `None` = go on without the LLM.
fn llm_or_fallback<T>(answer: Result<T, SummarizerError>, wait_for_llm: bool) -> Result<Option<T>, CaptureError> {
    match answer {
        Ok(a) => Ok(Some(a)),
        Err(SummarizerError::Http(e)) if wait_for_llm => Err(CaptureError::LlmUnavailable(e)),
        Err(e) => {
            eprintln!("memory-capture fallback: {e}");
            Ok(None)
        }
    }
}

/// Facts about the user come from the user's words alone, the others also from the answer.
/// An answer that cannot be read means no facts; what the other call found is kept.
fn facts_of_turn(
    s: &dyn Summarizer,
    tenant_id: &str,
    summary: &str,
    transcript: &TurnTranscript,
    known: &[Value],
    wait_for_llm: bool,
) -> Result<Vec<Value>, CaptureError> {
    let question = transcript.question.trim();
    let mut out = vec![];
    if !question.is_empty() {
        out = llm_or_fallback(s.user_facts(tenant_id, question, known), wait_for_llm)?.unwrap_or_default();
    }
    let others = s.triples(tenant_id, summary, &transcript.prompt_text(), &with_facts(known, &out));
    out.extend(llm_or_fallback(others, wait_for_llm)?.unwrap_or_default());
    Ok(out)
}

/// `wait_for_llm`: an unreachable LLM is an error (try again later) instead of the deterministic route.
#[allow(clippy::too_many_arguments)]
pub fn plan_capture_turn_used(
    tenant_id: &str,
    transcript: &TurnTranscript,
    session_id: &str,
    turn_id: Option<&str>,
    existing_summaries: &[Value],
    triples_override: Option<Vec<Value>>,
    known_facts: &[Value],
    summarizer: Option<&dyn Summarizer>,
    wait_for_llm: bool,
) -> Result<(CapturePlan, SummarizerUsed), CaptureError> {
    if tenant_id.trim().is_empty() {
        return Err(CaptureError::TenantIdRequired);
    }
    if transcript.is_empty() {
        return Err(CaptureError::TextRequired);
    }
    let candidates = select_topic_candidates(existing_summaries);
    // Redelivered turn: no LLM spend.
    if candidates.iter().any(|c| {
        should_skip_turn(c.get("last_processed_turn_id").and_then(|v| v.as_str()), turn_id)
    }) {
        return Err(CaptureError::TurnAlreadyProcessed);
    }

    let llm = match summarizer {
        Some(s) => llm_or_fallback(s.summarize(tenant_id, &candidates, &transcript.prompt_text()), wait_for_llm)?,
        None => None,
    };
    let (topic, used) = match llm {
        Some(out) => (topic_from_llm(out, &candidates, session_id, turn_id), SummarizerUsed::Llm),
        None => (
            route_and_summarize_titled(
                &candidates,
                &transcript.plain_text(),
                Some(transcript.question.as_str()),
                session_id,
                turn_id,
            )?,
            SummarizerUsed::Fallback,
        ),
    };

    let mut triples = match triples_override {
        Some(t) => t,
        None => {
            // Rules read the summary, and with it the answer: only where there is no LLM at all.
            let found = match (used, summarizer) {
                (_, None) => extract_triples(&topic.summary_text, &topic.topic_id, session_id),
                (SummarizerUsed::Fallback, _) => vec![],
                (SummarizerUsed::Llm, Some(s)) => {
                    facts_of_turn(s, tenant_id, &topic.summary_text, transcript, known_facts, wait_for_llm)?
                }
            };
            let stamp = |mut t: Value| {
                t["metadata"] = json!({"topic_id": topic.topic_id, "session_id": session_id});
                t
            };
            found.into_iter().map(stamp).collect()
        }
    };
    // A change that only the answer tells is not one, and its new object is not a fact either.
    let changes = |t: &Value| t["replaces"].as_array().is_some_and(|r| !r.is_empty());
    triples.retain(|t| !changes(t) || said_by_user(t, &transcript.question));
    let items = items_from_topic(&topic);
    Ok((
        CapturePlan {
            topic,
            items,
            triples,
        },
        used,
    ))
}

#[derive(Debug, Clone, Default)]
pub struct CaptureChatMeta {
    pub principal_id: Option<String>,
    pub agent_name: Option<String>,
    pub agent_version: Option<String>,
    /// Verbatim `recent_turns` text → memory_chat_messages.
    pub messages: Vec<ChatTurnMessage>,
}

/// Live capture: plan (LLM or fallback) → persist in one tenant TX → done envelope.
#[allow(clippy::too_many_arguments)]
fn capture_turn<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    transcript: &TurnTranscript,
    session_id: &str,
    turn_id: &str,
    existing_summaries: &[Value],
    triples_override: Option<Vec<Value>>,
    known_facts: &[Value],
    chat: CaptureChatMeta,
    summarizer: Option<&dyn Summarizer>,
    wait_for_llm: bool,
) -> Result<(Envelope, SummarizerUsed), CaptureError> {
    let (plan, used) = plan_capture_turn_used(
        tenant_id,
        transcript,
        session_id,
        Some(turn_id),
        existing_summaries,
        triples_override,
        known_facts,
        summarizer,
        wait_for_llm,
    )?;
    let embedded: Vec<Value> = plan
        .items
        .iter()
        .map(|i| {
            plan_embed(
                i.get("memory_type")
                    .and_then(|v| v.as_str())
                    .unwrap_or("episodic"),
            )
        })
        .collect();
    let persisted = persist_capture_result(
        client,
        tenant_id,
        &PersistCaptureInput {
            topic: Some(plan.topic.clone()),
            items: plan.items.clone(),
            triples: plan.triples.clone(),
            session_id: Some(session_id.to_string()),
            principal_id: chat.principal_id,
            agent_name: chat.agent_name,
            agent_version: chat.agent_version,
            turn_id: Some(turn_id.to_string()),
            messages: chat.messages,
        },
    )?;

    let topic_out = persisted
        .topic
        .clone()
        .unwrap_or_else(|| plan.topic.to_value());
    // After the commit: the rows are safe whatever the Gateway does.
    let embedder = GatewayEmbedder::from_env(EMBED_TIMEOUT);
    let embedding = embed_captured(client, embedder.as_ref().map(|e| e as &dyn Embedder), tenant_id, &persisted.items);
    let items_out = if persisted.items.is_empty() {
        plan.items
    } else {
        persisted.items
    };
    build_capture_done_envelope(
        tenant_id,
        topic_out,
        items_out,
        plan.triples,
        persisted.graph,
        embedded,
    )
    .map(|mut env| {
        env.payload["embedding"] = embedding;
        (env, used)
    })
}

/// The conversation's topics and the user's facts, once it is clear that the turn may and must be saved.
fn open_turn<C: PgClient>(
    client: &mut C,
    tenant_id: &str,
    session_id: &str,
    principal_id: Option<&str>,
    turn_id: &str,
    question: &str,
) -> Result<(Vec<Value>, Vec<Value>), StoreError> {
    with_tenant_tx(client, tenant_id, |c| {
        check_turn(c, tenant_id, session_id, principal_id, Some(turn_id))?;
        let topics = c.query(
            LIST_TOPICS_BY_SESSION_SQL,
            &[json!(session_id), json!(principal_id.unwrap_or("")), json!(turn_id)],
        )?;
        let scope = Scope { tenant_id, principal_id, session_id: Some(session_id) };
        Ok((topics, known_facts(c, scope, question, Some(turn_id))?))
    })
}

/// One capture message → `(status, json body)`. An unreachable LLM is worked around at once.
pub fn handle_capture_request(raw: &[u8]) -> Result<(u16, String), CaptureError> {
    capture_message(raw, false)
}

pub fn capture_message(raw: &[u8], wait_for_llm: bool) -> Result<(u16, String), CaptureError> {
    let text = str::from_utf8(raw).unwrap_or("");
    let v: Value = if text.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(text).map_err(|_| CaptureError::TextRequired)?
    };
    let nonblank = |v: Option<&Value>| {
        v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    };
    let tenant_id = nonblank(v.get("tenant_id")).ok_or(CaptureError::TenantIdRequired)?;
    if Uuid::parse_str(&tenant_id).is_err() {
        return Err(CaptureError::TenantIdInvalid);
    }
    let payload = v.get("payload").cloned().unwrap_or(json!({}));
    // A turn without any id is recognized by its content when it is delivered again.
    let turn_id = nonblank(payload.get("turn_id"))
        .or_else(|| nonblank(payload.get("last_processed_turn_id")))
        .or_else(|| nonblank(v.get("id")))
        .unwrap_or_else(|| format!("turn:{:x}", Sha256::digest(raw)));
    // A run without a conversation is one of its own: a shared name would mix users.
    let session_id = nonblank(payload.get("session_id")).unwrap_or_else(|| turn_id.clone());

    // Summary input = question + answer (recent_turns), never question-only when the answer is there.
    let transcript = transcript_from_payload(&payload);
    if transcript.is_empty() {
        return Err(CaptureError::TextRequired);
    }

    let principal_id = nonblank(payload.pointer("/principal/id")).or_else(|| nonblank(payload.get("principal_id")));
    let mut client = open_pg_client()?;
    let stored = open_turn(&mut client, &tenant_id, &session_id, principal_id.as_deref(), &turn_id, &transcript.question);
    let (topics, facts) = match stored {
        Ok(t) => t,
        Err(StoreError::TurnAlreadyStored) => return Ok(already_stored(&tenant_id)),
        Err(e) => return Err(e.into()),
    };
    let existing = payload
        .get("existing_summaries")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .cloned()
        .unwrap_or(topics);
    let triples_override = payload
        .get("triples")
        .and_then(|v| v.as_array())
        .cloned();

    let agent_name = nonblank(payload.get("agent_name").or_else(|| payload.get("name")));
    let agent_version = nonblank(payload.get("agent_version").or_else(|| payload.get("version")));

    let messages = payload
        .get("recent_turns")
        .and_then(|v| v.as_array())
        .map(|arr| chat_messages_from_turns(arr))
        .unwrap_or_default();

    let summarizer = LlmGatewaySummarizer::from_env();
    let (env, used) = match capture_turn(
        &mut client,
        &tenant_id,
        &transcript,
        &session_id,
        &turn_id,
        &existing,
        triples_override,
        &facts,
        CaptureChatMeta {
            principal_id,
            agent_name,
            agent_version,
            messages,
        },
        summarizer.as_ref().map(|s| s as &dyn Summarizer),
        wait_for_llm,
    ) {
        Ok(e) => e,
        Err(CaptureError::TurnAlreadyProcessed) => return Ok(already_stored(&tenant_id)),
        Err(e) => return Err(e),
    };
    let mut out = serde_json::to_value(&env).map_err(|_| CaptureError::TextRequired)?;
    out["payload"]["summarizer"] = json!(used.as_str());
    if let Some(id) = v.get("id") {
        out["id"] = id.clone();
    }
    Ok((200, out.to_string()))
}

fn already_stored(tenant_id: &str) -> (u16, String) {
    let noop = json!({
        "type": "memory.capture.done",
        "tenant_id": tenant_id,
        "payload": {"status": "noop", "reason": "turn_already_processed"}
    });
    (200, noop.to_string())
}

/// Event for a capture that was given up: ids and the reason, no conversation text.
pub fn capture_error_event(raw: &[u8], e: &CaptureError) -> Value {
    let v: Value = serde_json::from_slice(raw).unwrap_or_default();
    json!({"type": "memory.capture.error", "id": v["id"], "tenant_id": v["tenant_id"], "error": e.to_string()})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn topic_merge_on_title_overlap() {
        let existing = vec![json!({
            "topic_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "topic_title": "Tokyo",
            "summary_text": "Planning Tokyo",
            "turn_count": 1
        })];
        let row = route_and_summarize(&existing, "Tokyo hotels next week", "s1", Some("t2"))
            .unwrap();
        assert_eq!(row.topic_id, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa");
        assert_eq!(row.turn_count, 2);
        assert!(row.summary_text.contains("hotels"));
    }

    #[test]
    fn topic_ltm_handle_capture_shape() {
        let env = handle_capture("tenant-a", "remember the meeting").unwrap();
        assert_eq!(env.event_type, "memory.capture.done");
        assert!(env.payload.get("topic").is_some());
        let items = env.payload["items"].as_array().unwrap();
        assert!(items.iter().any(|i| i["memory_type"] == "short_term"));
        assert!(items.iter().any(|i| i["memory_type"] == "episodic"));
        assert!(env.payload.get("triples").is_some());
    }

    #[test]
    fn cursor_idempotent_skip() {
        let existing = vec![json!({
            "topic_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "topic_title": "Tokyo",
            "summary_text": "Planning Tokyo",
            "turn_count": 1,
            "last_processed_turn_id": "turn-1"
        })];
        let err = route_and_summarize(&existing, "Tokyo again", "s1", Some("turn-1")).unwrap_err();
        assert_eq!(err, CaptureError::TurnAlreadyProcessed);
    }

    use crate::summarizer::{SummarizerError, TurnTranscript as Tt};
    use std::cell::Cell;

    struct FakeSummarizer {
        reply: Result<LlmSummary, SummarizerError>,
        triples: Result<Vec<Value>, SummarizerError>,
        calls: Cell<usize>,
        seen: std::cell::RefCell<String>,
    }

    impl Summarizer for FakeSummarizer {
        fn summarize(&self, _t: &str, _c: &[Value], transcript: &str) -> Result<LlmSummary, SummarizerError> {
            self.calls.set(self.calls.get() + 1);
            *self.seen.borrow_mut() = transcript.to_string();
            self.reply.clone()
        }
        fn user_facts(&self, _t: &str, q: &str, _k: &[Value]) -> Result<Vec<Value>, SummarizerError> {
            match q {
                "나 서울 살아" => Ok(vec![json!({"subject": "사용자", "predicate": "거주지", "object": "서울"})]),
                "못 읽음" => Err(SummarizerError::BadResponse),
                _ => Ok(vec![]),
            }
        }
        fn triples(&self, _t: &str, _s: &str, _turn: &str, _k: &[Value]) -> Result<Vec<Value>, SummarizerError> {
            self.triples.clone()
        }
    }

    fn turn() -> Tt {
        Tt {
            question: "오늘 서울 날씨".into(),
            answer: "맑고 최고 3도입니다.".into(),
            notes: vec![],
        }
    }

    /// The summary says what the answer said: no facts by rule from it when a reply cannot be read.
    #[test]
    fn unread_facts_are_no_facts() {
        let facts = |question: &str, others: SummarizerError, wait: bool| {
            let s = FakeSummarizer {
                reply: Ok(LlmSummary { topic_id: None, title: "알레르기".into(), summary: "[Person:사용자] -HAS-> [Thing:우유 알레르기]".into() }),
                triples: Err(others),
                calls: Cell::new(0),
                seen: Default::default(),
            };
            let t = Tt { question: question.into(), ..turn() };
            plan_capture_turn_used("t", &t, "s", Some("r"), &[], None, &[], Some(&s), wait).map(|(p, _)| p.triples)
        };
        let http = || SummarizerError::Http("timeout".into());
        assert!(facts("못 읽음", SummarizerError::BadResponse, true).unwrap().is_empty());
        // What the other call found is kept.
        for (others, wait) in [(SummarizerError::BadResponse, true), (http(), false)] {
            assert_eq!(facts("나 서울 살아", others, wait).unwrap()[0]["object"], json!("서울"));
        }
        assert!(matches!(facts("나 서울 살아", http(), true), Err(CaptureError::LlmUnavailable(_))), "try again later");
    }

    #[test]
    fn llm_summary_continues_known_topic_and_uses_llm_triples() {
        let existing = vec![json!({
            "topic_id": "t1", "topic_title": "날씨", "summary_text": "이전",
            "turn_count": 2, "episodic_item_id": "e1", "last_processed_turn_id": "turn-0"
        })];
        let f = FakeSummarizer {
            reply: Ok(LlmSummary { topic_id: Some("t1".into()), title: "서울 날씨".into(), summary: "맑음 3도 안내".into() }),
            triples: Ok(vec![json!({"subject": "서울", "predicate": "날씨", "object": "맑음"})]),
            calls: Cell::new(0),
            seen: Default::default(),
        };
        let (plan, used) =
            plan_capture_turn_used("tn", &turn(), "s", Some("turn-1"), &existing, None, &[], Some(&f), false).unwrap();
        assert_eq!(used, SummarizerUsed::Llm);
        assert!(f.seen.borrow().contains("에이전트: 맑고 최고 3도입니다."), "answer goes to the LLM");
        assert_eq!(plan.topic.topic_id, "t1");
        assert_eq!(plan.topic.turn_count, 3);
        assert_eq!(plan.topic.episodic_item_id.as_deref(), Some("e1"));
        assert_eq!(plan.topic.summary_text, "맑음 3도 안내");
        assert_eq!(plan.triples[0]["subject"], json!("서울"));
        assert_eq!(plan.triples[0]["metadata"]["topic_id"], json!("t1"));
    }

    #[test]
    fn llm_failure_falls_back_with_question_title_and_answer_in_summary() {
        let f = FakeSummarizer {
            reply: Err(SummarizerError::BadResponse),
            triples: Ok(vec![]),
            calls: Cell::new(0),
            seen: Default::default(),
        };
        let (plan, used) = plan_capture_turn_used("tn", &turn(), "s", Some("turn-1"), &[], None, &[], Some(&f), false).unwrap();
        assert_eq!(used, SummarizerUsed::Fallback);
        assert_eq!(plan.topic.topic_title, "오늘 서울 날씨");
        assert_eq!(plan.topic.summary_text, "오늘 서울 날씨\n맑고 최고 3도입니다.");
        assert!(plan.triples.is_empty(), "no facts by rule from what the answer says");
    }

    #[test]
    fn no_summarizer_is_fallback_and_redelivery_skips_llm() {
        let (_, used) = plan_capture_turn_used("tn", &turn(), "s", Some("turn-1"), &[], None, &[], None, false).unwrap();
        assert_eq!(used, SummarizerUsed::Fallback);
        let f = FakeSummarizer {
            reply: Err(SummarizerError::BadResponse),
            triples: Ok(vec![]),
            calls: Cell::new(0),
            seen: Default::default(),
        };
        let existing = vec![json!({"topic_id": "t1", "last_processed_turn_id": "turn-1"})];
        let err = plan_capture_turn_used("tn", &turn(), "s", Some("turn-1"), &existing, None, &[], Some(&f), false).unwrap_err();
        assert_eq!(err, CaptureError::TurnAlreadyProcessed);
        assert_eq!(f.calls.get(), 0);
    }


    #[test]
    fn long_korean_summary_is_cut_on_char_boundaries() {
        let topic = TopicSummaryRow {
            topic_id: "t".into(),
            session_id: "s".into(),
            topic_title: "날씨".into(),
            summary_text: "상".repeat(400),
            turn_count: 1,
            last_processed_turn_id: None,
            episodic_item_id: None,
        };
        let items = items_from_topic(&topic);
        let short = items[0]["content"].as_str().or_else(|| items[0]["text"].as_str()).unwrap_or("");
        assert!(short.is_empty() || short.chars().count() <= 278);
        let existing = vec![json!({"topic_id": "t", "topic_title": "날씨", "summary_text": "가".repeat(2100)})];
        let row = route_and_summarize(&existing, "날씨 계속 알려줘", "s", Some("x")).unwrap();
        assert!(row.summary_text.chars().count() <= 2000);
    }

}
