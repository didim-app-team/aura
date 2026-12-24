//! Capture summarizer — turn transcript (question + answer) → topic route/summary + triples.
//! Contract: deploy/docs/memory-capture-topic-ltm.md «요약 입력 · Summarizer (LLM Gateway)».
//!
//! The LLM path calls the LLM Gateway (`/v1/chat/completions`, tenant-attributed). Callers fall
//! back to the deterministic route/summary when it is unset or fails, so persist never blocks.

use crate::facts::said_by_user;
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

    /// What the user's own words tell, given what is `known` (`{id, fact}`): first the facts that have
    /// changed (subject and predicate of the fact, the new object, its id in `replaces`), then new ones.
    /// Never from a summary or an answer: they may be wrong about the user.
    fn user_facts(&self, tenant_id: &str, question: &str, known: &[Value]) -> Result<Vec<Value>, SummarizerError>;

    /// New SPO triples about anything but the user, from a summary and the turn, beyond `known`.
    fn triples(&self, tenant_id: &str, summary: &str, turn: &str, known: &[Value]) -> Result<Vec<Value>, SummarizerError>;
}

/// The list `key` of a reply. The model also writes the bare list, mostly `[]` for nothing.
fn reply_list(content: &str, key: &str) -> Option<Vec<Value>> {
    let list = content.find('[')?;
    if content.find('{').is_none_or(|object| list < object) {
        return serde_json::from_str(content.get(list..=content.rfind(']')?)?).ok();
    }
    extract_json_object(content)?.get(key)?.as_array().cloned()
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

/// Grammar, not a relation: `{"사용자 거주지", "은", "서울"}` is a fact cut at the wrong place.
pub const PARTICLES: &[&str] = &["은", "는", "이", "가", "을", "를", "의", "에"];

/// The words of a fact without spaces and particles, to see one that is only cut differently.
fn words(fact: &Value) -> String {
    let get = |k: &str| fact.get(k).and_then(Value::as_str).unwrap_or("").trim().to_lowercase();
    let p = get("predicate");
    let p = if PARTICLES.contains(&p.as_str()) { String::new() } else { p };
    [get("subject"), p, get("object")].concat().split_whitespace().collect()
}

const REQUEST_ENDS: &[&str] = &[
    "줘", "주세요", "줄래", "줄래요", "주라", "주십시오", "해라", "하세요", "까", "까요", "나요", "니", "냐", "는지", "은지", "을지", "어때", "어때요", "please",
    "뭐야", "뭐예요", "뭐지", "얼마야", "얼마예요", "어디야", "어디예요", "언제야", "언제예요", "누구야", "누구예요", "왜야", "궁금해", "궁금해요", "궁금합니다", "알려", "추천",
];
/// A request that is a lasting wish.
const STANDING: &[&str] = &["앞으로", "항상", "언제나", "매번", "이제부터", "지금부터", "always", "from now on"];
/// "나 새우 알레르기 있는데 메뉴 추천해줘": what comes before is told, not asked.
const TOLD_THEN_ASKED: &[&str] = &["는데", "은데", "인데", "니까", "라서", "어서", "아서"];
/// Not (yet) so, or no longer so.
const NOT_NOW: &[&str] = &[
    "예정", "계획", "다음 달", "다음달", "다음 주", "다음주", "내년", "내일", "모레", "만약", "이라면", "다면", "싶", "고민", "려고", "예전", "치고", "next", "will ", "if ",
];

/// Does the user state this, in the sentences `quote` is taken from? A request or a question that merely
/// contains the new value ("서울 날씨 알려줘") does not; nor do plans. Rather too strict: a missed
/// change leaves a fact too many, a wrong one takes a true fact away.
fn stated(question: &str, quote: &str, object: &str) -> bool {
    let flat = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let (text, quote, object) = (question.split('\n').map(flat).collect::<Vec<_>>().join("\n"), flat(quote), flat(object));
    let quote = quote.trim_end_matches(['.', '!', '?', ' ']);
    if object.is_empty() || quote == object || !quote.contains(&object) {
        return false;
    }
    let Some(start) = text.find(quote) else { return false };
    let end = start + quote.len();
    let stop = ['.', '!', '?', '\n', '。'];
    let from = text[..start].rfind(stop).map_or(0, |i| i + text[i..].chars().next().map_or(1, char::len_utf8));
    let to = text[end..].find(stop).map_or(text.len(), |i| end + i + 1);
    text[from..text.ceil_char_boundary(to)].split_inclusive(stop).all(|sentence| {
        !is_request(sentence) && !NOT_NOW.iter().any(|w| sentence.contains(w))
    })
}

fn is_request(sentence: &str) -> bool {
    let words = sentence.trim_end_matches(|c: char| !c.is_alphanumeric());
    sentence.trim_end().ends_with('?') || REQUEST_ENDS.iter().any(|e| words.ends_with(e))
}

fn sentences(text: &str) -> impl Iterator<Item = &str> {
    text.split_inclusive(['.', '!', '?', '\n', '。'])
}

/// The part of a sentence that tells something: all of it, or what comes before the request.
fn told(sentence: &str) -> Option<&str> {
    if !is_request(sentence) || STANDING.iter().any(|w| sentence.contains(w)) {
        return Some(sentence);
    }
    let clause = |w: &&str| TOLD_THEN_ASKED.iter().any(|e| w.ends_with(e)) && !w.starts_with("궁금");
    let last = sentence.split_whitespace().rfind(clause)?;
    Some(&sentence[..last.as_ptr() as usize - sentence.as_ptr() as usize + last.len()])
}

/// Nothing but questions and requests has nothing to remember about the user.
fn tells(question: &str) -> bool {
    let question = question.to_lowercase();
    let any = sentences(&question).filter_map(told).any(|s| s.contains(char::is_alphanumeric));
    any
}

/// Is `object` only something the user asks about in this turn ("우유 알레르기 증상 알려줘")? Then it is
/// not known to be true.
fn only_asked(question: &str, object: &str) -> bool {
    let object = object.trim().to_lowercase();
    let names = |s: &str| s.contains(&object) || object.split_whitespace().any(|w| w.chars().count() > 1 && s.contains(w));
    let question = question.to_lowercase();
    names(&question) && !sentences(&question).filter_map(told).any(names)
}

const RELATIVES: &[&str] = &[
    "엄마", "어머니", "아빠", "아버지", "부모", "부모님", "동생", "형", "누나", "언니", "오빠", "남편", "아내", "배우자", "딸", "아들", "자녀", "가족", "친구", "여자친구", "남자친구",
];

/// The user, or someone or something of the user.
fn is_about_user(subject: &str) -> bool {
    let s = subject.trim().to_lowercase();
    ["사용자", "user", "the user"].iter().any(|u| s.starts_with(u)) || RELATIVES.contains(&s.as_str())
}

fn text_of(t: &Value, k: &str) -> Option<String> {
    t.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}
fn kind_of(t: &Value, k: &str) -> String {
    text_of(t, k).unwrap_or_else(|| "Entity".into())
}

/// Validate a changes reply. `no` counts from 1, as in the prompt; one change per fact.
/// A change that is told but not [`stated`] clearly ("부산으로 이사했는데 맛집 추천해줘") is only a new fact
/// beside the old one. Dropped: what is [`only_asked`] about, and what `known` already says.
pub fn parse_changes_reply(content: &str, question: &str, known: &[Value]) -> Option<Vec<Value>> {
    let mut seen = std::collections::HashSet::new();
    let mut unclear = Vec::new();
    let mut out = Vec::new();
    for t in &reply_list(content, "changes")? {
        let new = || {
            let no = t.get("no")?.as_u64()? as usize;
            let old = known.get(no.checked_sub(1)?)?;
            let new = json!({
                "replaces": [old.get("id")?],
                "subject": text_of(&old["fact"], "subject")?,
                "subject_type": kind_of(&old["fact"], "subject_type"),
                "predicate": text_of(&old["fact"], "predicate")?,
                "object": text_of(t, "object")?,
                "object_type": kind_of(t, "object_type"),
            });
            Some((no, new, t.get("quote")?.as_str()?))
        };
        let Some((no, mut new, quote)) = new() else { continue };
        let object = new["object"].as_str().unwrap_or("").to_string();
        if known.iter().any(|k| words(&k["fact"]) == words(&new)) {
            continue;
        }
        if stated(question, quote, &object) {
            if seen.insert(no) {
                out.push(new);
            }
        } else if said_by_user(&new, question) && !only_asked(question, &object) && !NOT_NOW.iter().any(|w| question.contains(w)) {
            new.as_object_mut()?.remove("replaces");
            unclear.push(new);
        }
    }
    out.extend(unclear);
    Some(out)
}

/// `known` together with `facts` of this turn: a change takes the place of its fact.
pub fn with_facts(known: &[Value], facts: &[Value]) -> Vec<Value> {
    let now = |k: &Value| {
        let c = facts.iter().find(|c| !c["replaces"][0].is_null() && c["replaces"][0] == k["id"]);
        c.map_or_else(|| k.clone(), |c| json!({"id": k["id"], "fact": c}))
    };
    let new = facts.iter().filter(|f| f.get("replaces").is_none()).map(|f| json!({"fact": f}));
    known.iter().map(now).chain(new).collect()
}

/// Validate a triple-extract reply (max [`TRIPLES_MAX`], subject/predicate/object required).
/// Dropped: the assistant itself as subject ([`is_self_subject`]), a particle as predicate, and what
/// `known` already says.
pub fn parse_triples_reply(content: &str, known: &[Value]) -> Option<Vec<Value>> {
    let list = reply_list(content, "triples")?;
    let known_words: Vec<String> = known.iter().map(|k| words(&k["fact"])).collect();
    let triples = list.iter().filter_map(|t| {
        Some(json!({
            "subject": text_of(t, "subject")?,
            "subject_type": kind_of(t, "subject_type"),
            "predicate": text_of(t, "predicate")?,
            "object": text_of(t, "object")?,
            "object_type": kind_of(t, "object_type"),
        }))
    });
    let is_new = |t: &Value| {
        !is_self_subject(t["subject"].as_str().unwrap_or(""))
            && !PARTICLES.contains(&t["predicate"].as_str().unwrap_or(""))
            && !known_words.contains(&words(t))
    };
    Some(triples.filter(is_new).take(TRIPLES_MAX).collect())
}

const SUMMARIZE_SYSTEM: &str = "너는 대화 메모리 요약기다. 기존 주제 목록과 이번 대화 턴을 받는다. \
이번 턴이 기존 주제의 연속이면 그 topic_id를, 새 주제면 null을 고른다. \
선택한 주제의 이전 요약과 이번 턴을 합쳐 사용자가 무엇을 요청했는지, 사용자에 관한 사실·선호, \
그리고 실제로 얻은 결과(조회한 내용·만든 것)를 사실 위주로 800자 이내 한국어로 다시 요약한다. \
물어본 주제를 사용자의 상태나 선호로 쓰지 않는다(예: '우유 알레르기 증상을 물어봄' ○ · '우유 알레르기가 있음' ×). \
이전 요약의 내용이 바뀌었으면 옛 내용을 현재형으로 남기지 말고 지금 상태로 고쳐 쓴다\
(예: '서울에 거주하며'와 이사 소식 → '서울에 살다가 부산으로 이사해 지금은 부산에 거주함'). \
에이전트가 자기 능력·권한·접근·한계에 대해 한 말, 거절·사과·안내, 오류 이유는 적지 않는다. \
처리되지 않은 요청도 무엇을 요청했는지는 적고 끝에 '(미처리)'만 붙인다(이유는 적지 않는다). \
제목은 30자 이내 명사구. \
반드시 JSON 한 개만 출력: {\"topic_id\": string|null, \"title\": string, \"summary\": string}";

const CHANGES_SYSTEM: &str = "\
너는 저장된 사실이 바뀌었는지 판단한다. 입력은 '저장된 사실'과 사용자가 방금 한 '말'이다. 사용자가 그 말에서 저장된 사실이 이미 바뀌었거나 틀렸다고 직접 알려 줄 때만 고른다. 대부분의 말은 아무것도 바꾸지 않으므로 빈 배열이 보통이다.\n\
반드시 JSON 한 개만 출력한다: {\"changes\": [{\"no\": number, \"object\": string, \"object_type\": string, \"quote\": string}]}\n\
\n\
- no: 바뀐 사실의 번호. object: 그 사실의 object를 대신할 새 값. 사용자가 쓴 낱말 그대로 짧게 쓴다.\n\
- quote: 바뀌었다고 알려 주는 부분을 사용자의 말에서 글자 그대로 옮긴다. 새 값과 \"이사했어\", \"옮겼어\", \"바뀌었어\", \"아니라\" 같은 서술이 함께 들어가야 한다. 그런 부분이 없으면 바뀐 것이 아니다.\n\
\n\
바뀐 것이 아닌 예:\n\
- 낱말만 나옴: \"서울 날씨 알려줘\", \"대전 맛집 추천해줘\", \"인천에서 대구 가는 기차 있어?\"\n\
- 아직 일어나지 않은 일: 예정·계획·고민·가정(\"다음 달부터 라인에서 일해\")\n\
- 지난 일: \"예전에 대구 살았어\"\n\
- 잠깐 있는 곳: 여행·출장·방문\n\
- 둘 다 참일 수 있는 것: 좋아하는 것이 하나 늘어남\n\
- 다른 사람이나 다른 대상의 이야기\n\
- 새 값이 그 object와 다른 종류인 것: \"회사가 판교로 이전했어\"에서 판교는 회사 이름이 아니므로 직장은 그대로다\n\
- 사는 곳이 바뀌었다는 말이 아닌 것: \"대전에 집 샀어\", \"나 대전 사람이야\"";

const USER_FACTS_SYSTEM: &str = "\
너는 사용자가 방금 한 '말'에서 기억할 사실을 찾는다. 입력은 '저장된 사실'과 그 '말'이다. 묻거나 부탁하는 말이 대부분이므로 빈 배열이 보통이다. 반드시 JSON 한 개만 출력한다: {\"triples\": [{\"subject\": string, \"subject_type\": string, \"predicate\": string, \"object\": string, \"object_type\": string}]}\n\
\n\
triples: 사용자가 알려 준 새 사실 가운데 몇 달 뒤에도 쓸모 있는 것만 최대 8개.\n\
- 저장된 사실과 같은 내용을 표현만 바꿔 다시 쓰지 않는다.\n\
- subject는 대상의 이름만(\"사용자\", \"사용자의 동생\"), predicate는 관계를 나타내는 명사나 동사(\"거주지\", \"직업\", \"좋아함\", \"답변 형식\"), object는 값만 쓴다. \"은\", \"는\", \"이다\" 같은 조사만 predicate에 쓰지 않는다. 예: {\"subject\": \"사용자\", \"predicate\": \"거주지\", \"object\": \"대전\"}\n\
- 저장된 사실과 같은 종류의 관계면 그 predicate를 그대로 쓴다.\n\
- 쓰는 것: 사용자에 관한 사실·선호, 사용자가 알려 준 다른 사람이나 일의 사실, 되풀이되는 일정과 습관, \"앞으로\"·\"항상\" 지켜 달라는 답변 방식.\n\
- 사용자가 묻거나 찾아 달라고 한 주제는 사용자의 사실이 아니다. \"우유 알레르기 증상 알려줘\"는 사용자에게 우유 알레르기가 있다는 뜻이 아니고, \"디자이너 연봉 알려줘\"는 직업이 디자이너라는 뜻이 아니다.\n\
- 말에 없는 것을 짐작해서 쓰지 않는다. \"내가 어디 사는지 기억나?\"에는 쓸 것이 없다.\n\
- 아직 일어나지 않은 예정·계획·고민은 쓰지 않는다. \"다음 달에 이사할 예정\", \"다음 달부터 라인에서 일해\"는 지금 사는 곳이나 직장이 아니다. 여행·출장·방문으로 잠깐 있는 곳(\"나 지금 대전이야\")이나 집을 산 곳(\"대전에 아파트 샀어\" → 관계는 \"소유\")도 거주지가 아니다.\n\
- 쓰지 않는 것: 사용자가 무엇을 요청·질문·검색했다는 기록, 한 번뿐인 약속.";

const TRIPLES_SYSTEM: &str = "\
너는 지식 그래프 추출기다. 입력은 '알려진 사실'(이미 저장됨), '요약', '이번 턴'이다. 반드시 JSON 한 개만 출력한다: {\"triples\": [{\"subject\": string, \"subject_type\": string, \"predicate\": string, \"object\": string, \"object_type\": string}]}\n\
\n\
triples: 조회하거나 만든 결과에서 새로 알게 된 일·문서·조직의 사실 가운데 몇 달 뒤에도 쓸모 있는 것만 최대 8개. 없으면 빈 배열이고, 빈 배열이 보통이다.\n\
- 사용자와 사용자의 가족·친구·소유물에 관한 것은 쓰지 않는다. 그것은 따로 뽑으며, 에이전트가 사용자에 대해 한 말은 틀릴 수 있다.\n\
- 알려진 사실은 지금 참인 것이다. 요약에 그와 다른 옛 내용이 있으면 쓰지 않는다. 같은 내용을 표현만 바꿔 다시 쓰지 않는다.\n\
- subject는 대상의 이름만(\"프로젝트 A\", \"12월 회의록\"), predicate는 관계를 나타내는 명사나 동사(\"담당자\", \"마감일\", \"작성자\"), object는 값만 쓴다. \"은\", \"는\", \"이다\" 같은 조사만 predicate에 쓰지 않는다. 예: {\"subject\": \"프로젝트 A\", \"predicate\": \"담당자\", \"object\": \"이영희\"}\n\
- 알려진 사실과 같은 종류의 관계면 그 predicate를 그대로 쓴다.\n\
- 쓰지 않는 것: 무엇을 요청·질문·검색했다는 기록, 날씨·기온·시세처럼 곧 바뀌는 값, 한 번뿐인 약속, 예정·계획, 추천 목록, 지어낸 글의 내용, 일반 상식, 에이전트·어시스턴트·AI 자신의 능력·권한·한계·안내.";

/// One known fact per line.
fn facts_prompt(known: &[Value]) -> String {
    let part = |f: &Value, k: &str| {
        let s = f["fact"][k].as_str().unwrap_or("");
        json!(clip(&s.split_whitespace().collect::<Vec<_>>().join(" "), 200)).to_string()
    };
    let facts: Vec<String> = known
        .iter()
        .enumerate()
        .map(|(i, f)| {
            let (s, p, o) = (part(f, "subject"), part(f, "predicate"), part(f, "object"));
            format!("{{\"no\": {}, \"subject\": {s}, \"predicate\": {p}, \"object\": {o}}}", i + 1)
        })
        .collect();
    if facts.is_empty() { "없음".to_string() } else { facts.join("\n") }
}

fn words_prompt(question: &str, known: &[Value]) -> String {
    format!("저장된 사실:\n{}\n\n말:\n{}", facts_prompt(known), question.trim())
}

fn triples_user_prompt(summary: &str, turn: &str, known: &[Value]) -> String {
    let facts = facts_prompt(known);
    format!("알려진 사실:\n{facts}\n\n요약:\n{summary}\n\n이번 턴:\n{turn}")
}

/// Beside the data: as a rule among others in the system prompt it is not followed.
const SUMMARIZE_NOTE: &str = "주의: 사용자의 신상·상태·선호·가족은 이전 요약과 '사용자:' 말에 있는 것만 적는다. \
이번 답에서 에이전트가 사용자에 대해 한 말(기억, 짐작, 정리해 준 정보, 대신 써 준 글)은 틀릴 수 있으니 옮기지 말고, 무엇을 물었는지만 적는다.";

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
        "기존 주제:\n{}\n\n이번 턴:\n{}\n\n{SUMMARIZE_NOTE}",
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

    fn user_facts(&self, tenant_id: &str, question: &str, known: &[Value]) -> Result<Vec<Value>, SummarizerError> {
        if !tells(question) {
            return Ok(vec![]);
        }
        let mut out = vec![];
        if !known.is_empty() {
            let content = self.complete(tenant_id, CHANGES_SYSTEM, &words_prompt(question, known))?;
            out = parse_changes_reply(&content, question, known).unwrap_or_default();
        }
        let known = with_facts(known, &out);
        let content = self.complete(tenant_id, USER_FACTS_SYSTEM, &words_prompt(question, &known))?;
        let new = parse_triples_reply(&content, &known).ok_or(SummarizerError::BadResponse)?;
        out.extend(new.into_iter().filter(|t| !only_asked(question, t["object"].as_str().unwrap_or(""))));
        Ok(out)
    }

    fn triples(&self, tenant_id: &str, summary: &str, turn: &str, known: &[Value]) -> Result<Vec<Value>, SummarizerError> {
        let content = self.complete(tenant_id, TRIPLES_SYSTEM, &triples_user_prompt(summary, turn, known))?;
        let mut out = parse_triples_reply(&content, known).ok_or(SummarizerError::BadResponse)?;
        out.retain(|t| !is_about_user(t["subject"].as_str().unwrap_or("")));
        Ok(out)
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

    fn known(id: &str, s: &str, p: &str, o: &str) -> Value {
        json!({"id": id, "fact": {"subject": s, "predicate": p, "object": o}})
    }
    fn short(out: &[Value]) -> Vec<String> {
        out.iter().map(|t| format!("{}|{}|{} {}", t["subject"], t["predicate"], t["object"], t["replaces"]).replace('"', "")).collect()
    }

    #[test]
    fn a_change_names_a_known_fact_by_its_number() {
        let known = [known("a", "사용자", "거주지", "서울\n시"), known("b", "사용자", "좋아함", "배")];
        assert!(triples_user_prompt("요약", "턴", &known).starts_with(
            "알려진 사실:\n{\"no\": 1, \"subject\": \"사용자\", \"predicate\": \"거주지\", \"object\": \"서울 시\"}\n{\"no\": 2,"
        ));
        let said = "부산으로 이사했고 귤, 배 좋아해";
        let reply = |c: Value| short(&parse_changes_reply(&json!({"changes": c}).to_string(), said, &known).unwrap());
        let to = |no: Value, o: &str| json!({"no": no, "object": o, "quote": said, "subject": "x", "predicate": "은"});
        // Subject and relation are those of the fact, whatever the model writes.
        assert_eq!(reply(json!([to(json!(1), "부산"), to(json!(2), "귤")])), ["사용자|거주지|부산 [a]", "사용자|좋아함|귤 [b]"]);
        assert_eq!(reply(json!([to(json!(1), "부산"), to(json!(1), "귤")])).len(), 1, "one new value for a fact");
        for no in [json!(0), json!(3), json!(-1), json!("1"), json!(1.5), Value::Null] {
            assert!(reply(json!([to(no, "부산")])).is_empty());
        }
        assert!(reply(json!([to(json!(1), " "), to(json!(2), "배"), {"no": 1, "object": "부산"}])).is_empty(), "nothing new, no quote");
        assert!(parse_changes_reply("{\"triples\": []}", said, &known).is_none());

        let new = parse_changes_reply(&json!({"changes": [to(json!(1), "부산")]}).to_string(), said, &known).unwrap();
        let after = with_facts(&known, &new);
        assert_eq!((&after[0]["fact"]["object"], &after[1]), (&json!("부산"), &known[1]));
    }

    /// The new value has to be stated, not just mentioned.
    #[test]
    fn a_mention_is_no_statement() {
        for (said, quote) in [
            ("다시 서울로 이사 왔어", "서울로 이사 왔어"),
            ("고마워!  이제 서울 살아. 맛집 추천해줘", "이제 서울 살아"),
            ("맛집 추천해줘\n나 서울로 이사했어 ㅎㅎ", "나 서울로 이사했어"),
            ("I moved to 서울.", "moved to 서울."),
            ("서울로 이사했어", "서울로 이사했어."),
        ] {
            assert!(stated(said, quote, "서울"), "{said}");
        }
        for (said, quote) in [
            ("고마워. 오늘 서울 날씨 알려줘", "서울"),
            ("고마워. 오늘 서울 날씨 알려줘", "오늘 서울 날씨 알려줘"),
            ("고마워. 오늘 서울 날씨 알려줘.", "서울 날씨"),
            ("서울로 이사했어?", "서울로 이사했어"),
            ("서울로 이사하면 어떨까", "서울로 이사하면"),
            ("다음 달에 서울로 이사해", "서울로 이사해"),
            ("서울 살고 싶다", "서울 살고"),
            ("예전에 서울 살았어", "서울 살았어"),
            ("오늘 서울 날씨 알려줘", "서울로 이사했어"),
            ("이사했어", "이사했어"),
        ] {
            assert!(!stated(said, quote, "서울"), "{said}");
        }
    }

    #[test]
    fn what_is_only_asked_about_is_no_fact_about_the_user() {
        for (question, object) in [
            ("우유 알레르기 증상 알려줘", "우유"),
            ("고마워. 우유 알레르기 증상은?", "우유 알레르기"),
            ("당뇨 식단 추천", "당뇨"),
            ("고혈압에 좋은 운동이 뭐야", "고혈압"),
            ("우유 알레르기가 궁금한데 알려줘", "우유"),
            ("날이 추운데 와인 추천해줘", "와인"),
            ("Is milk allergy common?", "Milk"),
        ] {
            assert!(only_asked(question, object), "{question}");
        }
        for (question, object) in [
            ("나 우유 알레르기 있어", "우유"),
            ("나 우유 알레르기 있어. 우유 대신 뭐 마실까?", "우유"),
            ("나 새우 알레르기 있는데 저녁 추천해줘", "새우"),
            ("앞으로 답변은 항상 표로 정리해줘", "표 형식"),
            ("이제부터 영어로 대답해줘", "영어"),
            ("고마워, 정리해줘", "우유"),
        ] {
            assert!(!only_asked(question, object), "{question}");
        }
    }

    /// gemma-4-12b-it answers `[]` when there is nothing.
    #[test]
    fn a_bare_list_is_a_reply() {
        for empty in ["[]", "```json\n[]\n```", " [ ] ", "{\"triples\": [], \"changes\": []}"] {
            assert_eq!(parse_triples_reply(empty, &[]).unwrap(), [] as [Value; 0], "{empty}");
            assert_eq!(parse_changes_reply(empty, "q", &[]).unwrap(), [] as [Value; 0], "{empty}");
        }
        let bare = "[{\"subject\": \"프로젝트 B\", \"predicate\": \"담당자\", \"object\": \"박지훈\"}]";
        assert_eq!(short(&parse_triples_reply(bare, &[]).unwrap()), ["프로젝트 B|담당자|박지훈 null"]);
        for unread in ["", "없습니다", "][", "{\"triples\": [", "{\"triples\": \"[]\"}", "{\"facts\": 1}"] {
            assert!(parse_triples_reply(unread, &[]).is_none(), "{unread}");
        }
    }

    /// Told in passing: too unclear to close the old fact, but not lost.
    #[test]
    fn a_change_told_with_a_request_is_a_new_fact() {
        let known = [known("a", "사용자", "거주지", "서울")];
        let reply = |said: &str| {
            let v = json!({"changes": [{"no": 1, "object": "부산", "quote": said}]});
            short(&parse_changes_reply(&v.to_string(), said, &known).unwrap())
        };
        assert_eq!(reply("부산으로 이사했는데 맛집 추천해줘"), ["사용자|거주지|부산 null"]);
        for said in ["부산 맛집 추천해줘", "부산으로 이사할 예정인데 집 찾아줘", "이사했는데 맛집 추천해줘"] {
            assert!(reply(said).is_empty(), "{said}");
        }
    }

    #[test]
    fn a_turn_of_requests_tells_nothing() {
        for q in ["서울 날씨 알려줘", "내 직업이 뭐야?\n정리해줘!", "고혈압에 좋은 운동은?", " "] {
            assert!(!tells(q), "{q}");
        }
        for q in ["나 서울 살아. 날씨 알려줘", "앞으로 표로 정리해줘", "새우 알레르기 있는데 메뉴 추천해줘", "부산"] {
            assert!(tells(q), "{q}");
        }
    }

    #[test]
    fn who_belongs_to_the_user() {
        assert!(["사용자", "사용자의 동생", "User", "엄마"].iter().all(|s| is_about_user(s)));
        assert!(["프로젝트 A", "김민수", "친구들 모임"].iter().all(|s| !is_about_user(s)));
    }

    /// Replies of gemma-4-12b-it that stored facts twice.
    #[test]
    fn a_known_fact_cut_differently_is_not_new() {
        let known = [known("a", "사용자", "거주지", "서울"), known("b", "사용자", "직업", "개발자"), known("c", "서울", "현재 기온", "-0.1℃")];
        let reply = |t: Value| short(&parse_triples_reply(&json!({"triples": t}).to_string(), &known).unwrap());
        let t = |s: &str, p: &str, o: &str| json!({"subject": s, "predicate": p, "object": o});
        assert!(reply(json!([t("사용자 직업", "은", "개발자"), t("서울 현재 기온", "은", "-0.1℃"), t("사용자", "거주지", " 서울")])).is_empty());
        assert!(reply(json!([t("서울 현재", "기온", "-0.1℃")])).is_empty());
        assert!(reply(json!([t("사용자 거주지", "은", "부산")])).is_empty(), "no relation");
        assert_eq!(reply(json!([t("User", "is", "tall")])).len(), 1);
        assert_eq!(reply(json!([t("사용자", "좋아함", "은")])), ["사용자|좋아함|은 null"]);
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
        assert!(TRIPLES_SYSTEM.contains("AI 자신의 능력·권한·한계"));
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
