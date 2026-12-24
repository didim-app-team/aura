//! Capture summarizer — turn transcript (question + answer) → topic route/summary + triples.
//! Contract: deploy/docs/memory-capture-topic-ltm.md «요약 입력 · Summarizer (LLM Gateway)».
//!
//! The LLM path calls the LLM Gateway (`/v1/chat/completions`, tenant-attributed). Callers fall
//! back to the deterministic route/summary when it is unset or fails, so persist never blocks.

use serde_json::{json, Value};
use std::time::Duration;
use thiserror::Error;

/// Max characters of the incremental summary the LLM is asked to keep.
pub const SUMMARY_MAX_CHARS: usize = 800;
/// Max triples accepted from one extract call.
pub const TRIPLES_MAX: usize = 8;
/// Answer characters kept in the deterministic (fallback) summary.
const FALLBACK_ANSWER_CHARS: usize = 300;
/// Transcript characters sent for a whole-session resummarize (latest part kept).
pub const RESUMMARIZE_MAX_CHARS: usize = 24_000;

#[derive(Debug, Clone, Error, PartialEq, Eq)]
pub enum SummarizerError {
    /// No answer, or an answer that may be another one in a moment.
    #[error("summarizer_http:{0}")]
    Http(String),
    /// The Gateway refuses this call (budget, unknown model, …).
    #[error("summarizer_refused:{0}")]
    Refused(u16),
    #[error("summarizer_bad_response")]
    BadResponse,
}

/// One turn as the summarizer sees it (built from capture `recent_turns`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TurnTranscript {
    pub question: String,
    pub answer: String,
    /// Non-text parts as short notes (`[도구] weather`, `[화면] s1 컴포넌트 2개`).
    pub notes: Vec<String>,
}

impl TurnTranscript {
    /// Labeled text for the LLM prompt.
    pub fn prompt_text(&self) -> String {
        let mut lines = Vec::new();
        if !self.question.trim().is_empty() {
            lines.push(format!("사용자: {}", self.question.trim()));
        }
        if !self.answer.trim().is_empty() {
            lines.push(format!("에이전트: {}", self.answer.trim()));
        }
        lines.extend(self.notes.iter().cloned());
        lines.join("\n")
    }

    /// Deterministic summary text: question, then the head of the answer, then notes.
    pub fn plain_text(&self) -> String {
        let mut lines = Vec::new();
        if !self.question.trim().is_empty() {
            lines.push(self.question.trim().to_string());
        }
        let a = self.answer.trim();
        if !a.is_empty() {
            let head: String = a.chars().take(FALLBACK_ANSWER_CHARS).collect();
            lines.push(if a.chars().count() > FALLBACK_ANSWER_CHARS {
                format!("{head}…")
            } else {
                head
            });
        }
        lines.extend(self.notes.iter().cloned());
        lines.join("\n")
    }

    pub fn is_empty(&self) -> bool {
        self.question.trim().is_empty() && self.answer.trim().is_empty() && self.notes.is_empty()
    }
}

fn part_notes(parts: &[Value]) -> Vec<String> {
    let mut out = Vec::new();
    for p in parts {
        match p.get("type").and_then(|v| v.as_str()) {
            Some("tool-call") => {
                let name = p.get("toolName").and_then(|v| v.as_str()).unwrap_or("tool");
                out.push(format!("[도구] {name}"));
            }
            Some("a2ui") => {
                let mut surfaces: Vec<String> = Vec::new();
                let mut components = 0usize;
                for m in p.get("messages").and_then(|v| v.as_array()).into_iter().flatten() {
                    for key in ["createSurface", "updateComponents", "surfaceUpdate"] {
                        if let Some(o) = m.get(key) {
                            if let Some(id) = o.get("surfaceId").and_then(|v| v.as_str()) {
                                if !surfaces.iter().any(|s| s == id) {
                                    surfaces.push(id.to_string());
                                }
                            }
                            components += o
                                .get("components")
                                .and_then(|v| v.as_array())
                                .map(|a| a.len())
                                .unwrap_or(0);
                        }
                    }
                }
                if !surfaces.is_empty() || components > 0 {
                    let id = if surfaces.is_empty() { "화면".to_string() } else { surfaces.join(",") };
                    out.push(format!("[화면] {id} 컴포넌트 {components}개"));
                }
            }
            _ => {}
        }
    }
    out
}

/// Capture payload → turn transcript. `recent_turns` (question + answer) first; `text` /
/// `messages` only when it is missing (never question-only when the answer is there).
pub fn transcript_from_payload(payload: &Value) -> TurnTranscript {
    let mut t = TurnTranscript::default();
    if let Some(turns) = payload.get("recent_turns").and_then(|v| v.as_array()) {
        for turn in turns {
            let content = turn
                .get("content")
                .or_else(|| turn.get("text"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            match turn.get("role").and_then(|v| v.as_str()) {
                Some("user") if t.question.is_empty() => t.question = content.to_string(),
                Some("assistant") => {
                    if !content.is_empty() {
                        if !t.answer.is_empty() {
                            t.answer.push('\n');
                        }
                        t.answer.push_str(content);
                    }
                    if let Some(parts) = turn.get("parts").and_then(|v| v.as_array()) {
                        t.notes.extend(part_notes(parts));
                    }
                }
                _ => {}
            }
        }
    }
    if t.question.is_empty() {
        if let Some(s) = payload.get("text").and_then(|v| v.as_str()) {
            t.question = s.to_string();
        }
    }
    if t.is_empty() {
        if let Some(arr) = payload.get("messages").and_then(|v| v.as_array()) {
            t.question = arr
                .iter()
                .filter_map(|m| m.get("content").and_then(|c| c.as_str()))
                .collect::<Vec<_>>()
                .join("\n");
        }
    }
    t
}

/// LLM route/summary result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LlmSummary {
    /// `Some` only when it names one of the candidate topics.
    pub topic_id: Option<String>,
    pub title: String,
    pub summary: String,
}

pub trait Summarizer {
    /// Route the turn to a candidate topic (or a new one) and return the updated summary.
    fn summarize(
        &self,
        tenant_id: &str,
        candidates: &[Value],
        transcript: &str,
    ) -> Result<LlmSummary, SummarizerError>;

    /// Schema-less SPO triples from a summary. `known`: `{id, content}` of the user's facts; a triple's
    /// `replaces` holds the ids of those that `turn` says are no longer true.
    fn triples(&self, tenant_id: &str, summary: &str, turn: &str, known: &[Value]) -> Result<Vec<Value>, SummarizerError>;
}

/// First `{…}` object in a model reply (tolerates prose or code fences around it).
pub fn extract_json_object(content: &str) -> Option<Value> {
    let start = content.find('{')?;
    let end = content.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str(&content[start..=end]).ok()
}

fn clip(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

/// Validate a summarize reply against the candidate topic ids.
pub fn parse_summary_reply(content: &str, candidates: &[Value]) -> Option<LlmSummary> {
    let v = extract_json_object(content)?;
    let summary = clip(v.get("summary").and_then(|x| x.as_str())?, SUMMARY_MAX_CHARS);
    let title = clip(v.get("title").and_then(|x| x.as_str()).unwrap_or(""), 80);
    if summary.is_empty() || title.is_empty() {
        return None;
    }
    let topic_id = v
        .get("topic_id")
        .and_then(|x| x.as_str())
        .filter(|id| {
            candidates
                .iter()
                .any(|c| c.get("topic_id").and_then(|t| t.as_str()) == Some(*id))
        })
        .map(str::to_string);
    Some(LlmSummary { topic_id, title, summary })
}

/// Subjects that mean the assistant itself. Triples about it (abilities, access, limits,
/// advice) are claims from one turn, not facts about the user: recalled later they override
/// the tools actually bound ("에이전트 -접근할 수 없음-> 노션 계정" kept a Notion agent from
/// calling its working tools).
const SELF_SUBJECTS: &[&str] = &[
    "에이전트",
    "ai 에이전트",
    "어시스턴트",
    "ai 어시스턴트",
    "ai",
    "챗봇",
    "assistant",
    "agent",
    "ai agent",
    "ai assistant",
    "bot",
    "chatbot",
];

/// True when `subject` names the assistant itself (case and spacing ignored).
pub fn is_self_subject(subject: &str) -> bool {
    let norm = subject.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    SELF_SUBJECTS.contains(&norm.as_str())
}

/// Validate a triple-extract reply (max [`TRIPLES_MAX`], subject/predicate/object required).
/// Triples whose subject is the assistant itself ([`is_self_subject`]) are dropped.
/// `replaces` counts from 1 in the reply (as in the prompt) and names ids of `known` in the result.
pub fn parse_triples_reply(content: &str, known: &[Value]) -> Option<Vec<Value>> {
    let v = extract_json_object(content)?;
    let arr = v.get("triples")?.as_array()?;
    let out: Vec<Value> = arr
        .iter()
        .filter_map(|t| {
            let s = t.get("subject")?.as_str()?.trim();
            let p = t.get("predicate")?.as_str()?.trim();
            let o = t.get("object")?.as_str()?.trim();
            if s.is_empty() || p.is_empty() || o.is_empty() || is_self_subject(s) {
                return None;
            }
            let replaces: Vec<&Value> = t
                .get("replaces")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|n| known.get((n.as_u64()? as usize).checked_sub(1)?)?.get("id"))
                .collect();
            Some(json!({
                "replaces": replaces,
                "subject": s,
                "subject_type": t.get("subject_type").and_then(|x| x.as_str()).unwrap_or("Entity"),
                "predicate": p,
                "object": o,
                "object_type": t.get("object_type").and_then(|x| x.as_str()).unwrap_or("Entity"),
            }))
        })
        .take(TRIPLES_MAX)
        .collect();
    Some(out)
}

const SUMMARIZE_SYSTEM: &str = "너는 대화 메모리 요약기다. 기존 주제 목록과 이번 대화 턴을 받는다. \
이번 턴이 기존 주제의 연속이면 그 topic_id를, 새 주제면 null을 고른다. \
선택한 주제의 이전 요약과 이번 턴을 합쳐 사용자가 무엇을 요청했는지, 사용자에 관한 사실·선호, \
그리고 실제로 얻은 결과(조회한 내용·만든 것)를 사실 위주로 800자 이내 한국어로 다시 요약한다. \
에이전트가 자기 능력·권한·접근·한계에 대해 한 말, 거절·사과·안내, 오류 이유는 적지 않는다. \
처리되지 않은 요청도 무엇을 요청했는지는 적고 끝에 '(미처리)'만 붙인다(이유는 적지 않는다). \
제목은 30자 이내 명사구. \
반드시 JSON 한 개만 출력: {\"topic_id\": string|null, \"title\": string, \"summary\": string}";

const TRIPLES_SYSTEM: &str = "너는 지식 그래프 추출기다. 요약에서 오래 유효한 사실만 \
(주어, 관계, 목적어) 트리플로 최대 8개 뽑는다. 엔티티 이름은 정규화한다(같은 대상은 같은 이름). \
에이전트·어시스턴트·AI 자신이 주어인 트리플(능력·권한·한계·안내)은 뽑지 않는다. \
'알려진 사실'에 같은 내용이 있으면 그 주어·관계·목적어 표현을 글자 그대로 쓴다. \
사용자가 '이번 턴'에서 알려진 사실이 바뀌었거나 틀렸다고 말했을 때만, 새 사실을 옛 사실과 같은 주어·관계로 쓰고 \
replaces에 옛 사실의 번호를 넣는다(예: 이사, 직장 변경, 정정). 둘 다 참일 수 있거나(예: 좋아하는 것이 하나 늘어남) \
확실하지 않으면 replaces를 빈 배열로 둔다. \
반드시 JSON 한 개만 출력: {\"triples\": [{\"subject\": string, \"subject_type\": string, \
\"predicate\": string, \"object\": string, \"object_type\": string, \"replaces\": number[]}]}";

fn triples_user_prompt(summary: &str, turn: &str, known: &[Value]) -> String {
    let facts: Vec<String> = known
        .iter()
        .enumerate()
        .map(|(i, f)| format!("{}. {}", i + 1, one_line(f.get("content").and_then(Value::as_str).unwrap_or(""))))
        .collect();
    let facts = if facts.is_empty() { "없음".to_string() } else { facts.join("\n") };
    format!("알려진 사실:\n{facts}\n\n요약:\n{summary}\n\n이번 턴:\n{turn}")
}

fn one_line(s: &str) -> String {
    clip(&s.split_whitespace().collect::<Vec<_>>().join(" "), 200)
}

fn summarize_user_prompt(candidates: &[Value], transcript: &str) -> String {
    let topics: Vec<Value> = candidates
        .iter()
        .filter_map(|c| {
            Some(json!({
                "topic_id": c.get("topic_id")?.as_str()?,
                "title": c.get("topic_title").and_then(|v| v.as_str()).unwrap_or(""),
                "summary": c.get("summary_text").and_then(|v| v.as_str()).unwrap_or(""),
            }))
        })
        .collect();
    format!(
        "기존 주제:\n{}\n\n이번 턴:\n{}",
        serde_json::to_string(&topics).unwrap_or_else(|_| "[]".into()),
        transcript
    )
}

/// LLM Gateway client (`AURA_LLM_GATEWAY_URL`).
#[derive(Debug, Clone)]
pub struct LlmGatewaySummarizer {
    pub base_url: String,
    pub model: String,
    pub timeout: Duration,
}

impl LlmGatewaySummarizer {
    /// `None` when `AURA_LLM_GATEWAY_URL` is unset (local / tests → deterministic fallback).
    pub fn from_env() -> Option<Self> {
        let base = std::env::var("AURA_LLM_GATEWAY_URL").ok()?;
        let base = base.trim().trim_end_matches('/').to_string();
        if base.is_empty() {
            return None;
        }
        let model = std::env::var("AURA_MEMORY_SUMMARY_MODEL")
            .ok()
            .filter(|m| !m.trim().is_empty())
            .unwrap_or_else(|| "aura-auto".into());
        Some(Self {
            base_url: base,
            model,
            timeout: Duration::from_secs(20),
        })
    }

    fn complete(&self, tenant_id: &str, system: &str, user: &str) -> Result<String, SummarizerError> {
        let body = json!({
            "model": self.model,
            "temperature": 0,
            "stream": false,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        });
        let url = format!("{}/v1/chat/completions", self.base_url);
        let http = |e: String| SummarizerError::Http(e);
        let call = || -> Result<Value, SummarizerError> {
            ureq::post(&url)
                .timeout(self.timeout)
                .set("x-aura-tenant-id", tenant_id)
                .set("x-aura-route-pin", "simple")
                .send_json(body.clone())
                .map_err(|e| match e {
                    ureq::Error::Status(s, _) if (400..500).contains(&s) && s != 408 && s != 429 => SummarizerError::Refused(s),
                    e => http(e.to_string()),
                })?
                .into_json()
                .map_err(|e| http(e.to_string()))
        };
        let v = crate::embed::blocking(call)?;
        v.pointer("/choices/0/message/content")
            .and_then(|c| c.as_str())
            .map(str::to_string)
            .ok_or(SummarizerError::BadResponse)
    }
}

impl Summarizer for LlmGatewaySummarizer {
    fn summarize(
        &self,
        tenant_id: &str,
        candidates: &[Value],
        transcript: &str,
    ) -> Result<LlmSummary, SummarizerError> {
        let content = self.complete(
            tenant_id,
            SUMMARIZE_SYSTEM,
            &summarize_user_prompt(candidates, transcript),
        )?;
        parse_summary_reply(&content, candidates).ok_or(SummarizerError::BadResponse)
    }

    fn triples(&self, tenant_id: &str, summary: &str, turn: &str, known: &[Value]) -> Result<Vec<Value>, SummarizerError> {
        let content = self.complete(tenant_id, TRIPLES_SYSTEM, &triples_user_prompt(summary, turn, known))?;
        parse_triples_reply(&content, known).ok_or(SummarizerError::BadResponse)
    }
}

/// Whole-session transcript for resummarize: `memory_chat_messages` rows (oldest first),
/// latest [`RESUMMARIZE_MAX_CHARS`] kept.
pub fn transcript_from_messages(rows: &[Value]) -> String {
    let mut lines: Vec<String> = Vec::new();
    for r in rows {
        let content = r.get("content").and_then(|v| v.as_str()).unwrap_or("").trim();
        let role = r.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let label = if role == "user" { "사용자" } else { "에이전트" };
        if !content.is_empty() {
            lines.push(format!("{label}: {content}"));
        }
        if let Some(parts) = r.get("parts").and_then(|v| v.as_array()) {
            lines.extend(part_notes(parts));
        }
    }
    let all = lines.join("\n");
    let n = all.chars().count();
    if n <= RESUMMARIZE_MAX_CHARS {
        all
    } else {
        all.chars().skip(n - RESUMMARIZE_MAX_CHARS).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcript_prefers_recent_turns_question_and_answer() {
        let t = transcript_from_payload(&json!({
            "text": "오늘 서울 날씨",
            "recent_turns": [
                {"role": "user", "content": "오늘 서울 날씨"},
                {"role": "assistant", "content": "맑고 최고 3도입니다.", "parts": [
                    {"type": "tool-call", "toolName": "weather"},
                    {"type": "a2ui", "messages": [
                        {"createSurface": {"surfaceId": "s1", "components": [{"id": "a"}, {"id": "b"}]}}
                    ]}
                ]}
            ]
        }));
        assert_eq!(t.question, "오늘 서울 날씨");
        assert_eq!(t.answer, "맑고 최고 3도입니다.");
        assert_eq!(t.notes, vec!["[도구] weather", "[화면] s1 컴포넌트 2개"]);
        assert_eq!(
            t.prompt_text(),
            "사용자: 오늘 서울 날씨\n에이전트: 맑고 최고 3도입니다.\n[도구] weather\n[화면] s1 컴포넌트 2개"
        );
        assert_eq!(
            t.plain_text(),
            "오늘 서울 날씨\n맑고 최고 3도입니다.\n[도구] weather\n[화면] s1 컴포넌트 2개"
        );
    }

    #[test]
    fn transcript_falls_back_to_text_then_messages() {
        assert_eq!(transcript_from_payload(&json!({"text": "q"})).question, "q");
        let t = transcript_from_payload(&json!({"messages": [{"content": "a"}, {"content": "b"}]}));
        assert_eq!(t.question, "a\nb");
        assert!(transcript_from_payload(&json!({})).is_empty());
    }

    #[test]
    fn fallback_answer_is_cut() {
        let t = TurnTranscript {
            question: "q".into(),
            answer: "가".repeat(FALLBACK_ANSWER_CHARS + 10),
            notes: vec![],
        };
        let plain = t.plain_text();
        assert!(plain.ends_with('…'));
        assert_eq!(plain.lines().nth(1).unwrap().chars().count(), FALLBACK_ANSWER_CHARS + 1);
    }

    #[test]
    fn summary_reply_accepts_known_topic_only() {
        let cands = vec![json!({"topic_id": "t1", "topic_title": "날씨"})];
        let ok = parse_summary_reply(
            "```json\n{\"topic_id\": \"t1\", \"title\": \"서울 날씨\", \"summary\": \"맑음 안내\"}\n```",
            &cands,
        )
        .unwrap();
        assert_eq!(ok.topic_id.as_deref(), Some("t1"));
        let unknown = parse_summary_reply(
            "{\"topic_id\": \"zzz\", \"title\": \"x\", \"summary\": \"y\"}",
            &cands,
        )
        .unwrap();
        assert_eq!(unknown.topic_id, None, "unknown id becomes a new topic");
        assert!(parse_summary_reply("{\"title\": \"x\"}", &cands).is_none());
        assert!(parse_summary_reply("no json", &cands).is_none());
        let long = format!("{{\"title\":\"t\",\"summary\":\"{}\"}}", "a".repeat(SUMMARY_MAX_CHARS + 50));
        assert_eq!(parse_summary_reply(&long, &[]).unwrap().summary.len(), SUMMARY_MAX_CHARS);
    }

    #[test]
    fn triples_reply_validated_and_capped() {
        let mut arr = vec![json!({"subject": "", "predicate": "p", "object": "o"})];
        for i in 0..12 {
            arr.push(json!({"subject": format!("s{i}"), "predicate": "p", "object": "o"}));
        }
        let content = json!({"triples": arr}).to_string();
        let out = parse_triples_reply(&content, &[]).unwrap();
        assert_eq!(out.len(), TRIPLES_MAX);
        assert_eq!(out[0]["subject"], json!("s0"));
        assert_eq!(out[0]["subject_type"], json!("Entity"));
    }

    #[test]
    fn a_reply_names_known_facts_by_their_number() {
        let known = [json!({"id": "a", "content": "사용자 거주지\n서울"}), json!({"id": "b", "content": "사용자 좋아함 배"})];
        assert!(triples_user_prompt("요약", "턴", &known).starts_with("알려진 사실:\n1. 사용자 거주지 서울\n2. 사용자 좋아함 배\n\n요약:"));
        let reply = |n: Value| {
            let t = json!({"triples": [{"subject": "s", "predicate": "p", "object": "o", "replaces": n}]});
            parse_triples_reply(&t.to_string(), &known).unwrap()[0]["replaces"].clone()
        };
        assert_eq!(reply(json!([2, 1])), json!(["b", "a"]));
        assert_eq!(reply(json!([0, 3, -1, "1", 1.5])), json!([]));
        assert_eq!((reply(json!(1)), reply(Value::Null)), (json!([]), json!([])));
    }

    #[test]
    fn triples_about_the_assistant_are_dropped() {
        let content = json!({"triples": [
            {"subject": "에이전트", "predicate": "접근할 수 없음", "object": "사용자의 노션 계정"},
            {"subject": " AI  에이전트 ", "predicate": "권고함", "object": "직접 확인"},
            {"subject": "Assistant", "predicate": "cannot", "object": "Notion"},
            {"subject": "사용자", "predicate": "사용함", "object": "노션"},
            {"subject": "에이전트 빌더", "predicate": "만듦", "object": "노션 에이전트"},
        ]})
        .to_string();
        let out = parse_triples_reply(&content, &[]).unwrap();
        let subjects: Vec<_> = out.iter().map(|t| t["subject"].as_str().unwrap()).collect();
        assert_eq!(subjects, vec!["사용자", "에이전트 빌더"]);
        assert!(is_self_subject("AGENT") && !is_self_subject("노션 에이전트"));
    }

    #[test]
    fn prompts_exclude_assistant_self_statements() {
        assert!(SUMMARIZE_SYSTEM.contains("자기 능력·권한·접근·한계"));
        assert!(SUMMARIZE_SYSTEM.contains("'(미처리)'"));
        assert!(TRIPLES_SYSTEM.contains("자신이 주어인 트리플"));
    }

    #[test]
    fn messages_transcript_keeps_latest_chars() {
        let rows = vec![
            json!({"role": "user", "content": "첫 질문"}),
            json!({"role": "assistant", "content": "답", "parts": [{"type": "tool-call", "toolName": "w"}]}),
        ];
        assert_eq!(transcript_from_messages(&rows), "사용자: 첫 질문\n에이전트: 답\n[도구] w");
        let big = vec![json!({"role": "user", "content": "x".repeat(RESUMMARIZE_MAX_CHARS + 100)})];
        assert_eq!(transcript_from_messages(&big).chars().count(), RESUMMARIZE_MAX_CHARS);
    }

    #[test]
    fn gateway_client_sends_tenant_and_parses_reply() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().unwrap();
            // Read the whole request (headers + body); answering earlier resets the client mid-send.
            let (mut raw, mut buf) = (Vec::new(), [0u8; 4096]);
            let req = loop {
                if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&raw[..end]).to_lowercase();
                    let len = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .map_or(0, |v| v.trim().parse::<usize>().unwrap());
                    if raw.len() >= end + 4 + len {
                        break String::from_utf8_lossy(&raw).to_string();
                    }
                }
                let n = sock.read(&mut buf).unwrap();
                assert!(n > 0, "client closed before the request was complete");
                raw.extend_from_slice(&buf[..n]);
            };
            let reply = json!({"choices": [{"message": {"content":
                "{\"topic_id\": null, \"title\": \"서울 날씨\", \"summary\": \"맑음\"}"}}]})
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                reply.len(),
                reply
            );
            sock.write_all(resp.as_bytes()).unwrap();
            req
        });
        let s = LlmGatewaySummarizer {
            base_url: format!("http://127.0.0.1:{port}"),
            model: "aura-auto".into(),
            timeout: Duration::from_secs(5),
        };
        let out = s.summarize("tenant-1", &[], "사용자: 서울 날씨").unwrap();
        assert_eq!(out.title, "서울 날씨");
        let req = server.join().unwrap().to_lowercase();
        assert!(req.starts_with("post /v1/chat/completions"));
        assert!(req.contains("x-aura-tenant-id: tenant-1"));
        assert!(req.contains("x-aura-route-pin: simple"));
    }

    #[test]
    fn gateway_client_error_is_reported() {
        let s = LlmGatewaySummarizer {
            base_url: "http://127.0.0.1:9".into(),
            model: "m".into(),
            timeout: Duration::from_millis(300),
        };
        assert!(matches!(s.summarize("t", &[], "x"), Err(SummarizerError::Http(_))));
    }
}
