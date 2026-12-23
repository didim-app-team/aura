//! Whose message is it, and when did the user ask for it?
//!
//! Only the fixed fields below count, per subject. Ids that merely appear in the content (tool results,
//! quoted text, another envelope) say nothing about ownership. Anything not covered is reported, not deleted.

use chrono::{DateTime, Duration, TimeZone, Utc};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub struct Message {
    pub seq: u64,
    pub subject: String,
    /// When JetStream stored it.
    pub time: DateTime<Utc>,
    pub data: Vec<u8>,
}

/// Stored messages in sequence order, a page at a time.
pub trait EventStore {
    fn streams(&self) -> &'static [&'static str];
    fn last_seq(&self, stream: &str) -> Result<u64, String>;
    /// Existing messages in `from..=end`, plus where to go on (`None` = done).
    fn read(&self, stream: &str, from: u64, end: u64) -> Result<(Vec<Message>, Option<u64>), String>;
    /// Overwrites the content. A message that is already gone is fine.
    fn delete(&self, stream: &str, seq: u64) -> Result<(), String>;
}

/// Counts, ids and states only — no conversation text.
const NO_TEXT: &[&str] = &[
    "aura.events.compliance.",
    "aura.events.memory.ttl.",
    "aura.events.memory.object_gc.",
    "aura.events.control.",
    "aura.events.agent.hitl.",
    "aura.events.mcp.tool.approval_denied",
    "aura.events.tasks.smoke.",
    "aura.tasks.compliance.",
];

/// Where each message type states its owner: (subject, tenant, principal, session, run or turn id).
/// Empty = the type does not say. For `*.invoke.done|error` the task-bridge writes these from the task.
type Rule = (&'static str, &'static str, &'static str, &'static str, &'static str);
const RULES: &[Rule] = &[
    ("aura.tasks.agent.invoke", "/principal/tenant_id", "/principal/id", "/session_id", "/run_id"),
    ("aura.tasks.mcp.invoke", "/principal/tenant_id", "/principal/id", "/session_id", "/run_id"),
    ("aura.tasks.memory.capture", "/tenant_id", "/payload/principal_id", "/payload/session_id", "/payload/turn_id"),
    ("aura.events.agent.invoke.done", "/tenant_id", "", "/payload/session_id", "/payload/run_id"),
    ("aura.events.mcp.invoke.done", "/tenant_id", "", "/payload/session_id", "/payload/run_id"),
    ("aura.events.agent.invoke.error", "/tenant_id", "/payload/principal_id", "/payload/session_id", "/payload/run_id"),
    ("aura.events.mcp.invoke.error", "/tenant_id", "/payload/principal_id", "/payload/session_id", "/payload/run_id"),
    (
        "aura.events.memory.capture.done",
        "/tenant_id",
        "",
        "/payload/topic/session_id",
        "/payload/topic/last_processed_turn_id",
    ),
];

/// The longest a run from before the approval can plausibly keep publishing (retries included).
/// Later messages without a run id are normal new traffic, not worth reporting.
const LATE_WORK: Duration = Duration::hours(1);

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Facts {
    pub tenant: Option<String>,
    pub principal: Option<String>,
    pub session: Option<String>,
    /// When the user asked (Gateway UUIDv7 run id).
    pub asked_at: Option<DateTime<Utc>>,
}

/// `None` = carries no conversation text. `Facts::default()` = cannot tell.
pub fn read_facts(subject: &str, data: &[u8]) -> Option<Facts> {
    if NO_TEXT.iter().any(|p| subject.starts_with(p)) {
        return None;
    }
    let Ok(v) = serde_json::from_slice::<Value>(data) else { return Some(Facts::default()) };
    if subject.starts_with("aura.dlq.") {
        // {src, echo|payload}: judge the original message by its own subject (dlq-replay.md).
        let src = v["src"].as_str().filter(|s| !s.starts_with("aura.dlq."));
        let original = [&v["echo"], &v["payload"]].into_iter().find(|x| !x.is_null());
        let (Some(src), Some(original)) = (src, original) else { return Some(Facts::default()) };
        let bytes = original.as_str().map_or_else(|| original.to_string(), str::to_string);
        return read_facts(src, bytes.as_bytes());
    }
    let Some((_, tenant, principal, session, run)) = RULES.iter().find(|r| r.0 == subject) else {
        return Some(Facts::default());
    };
    if subject == "aura.events.memory.capture.done" && v.pointer("/payload/status") == Some(&"noop".into()) {
        return None;
    }
    let get = |path: &str| {
        let s = if path.is_empty() { None } else { v.pointer(path)?.as_str() };
        s.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
    };
    let facts = Facts {
        tenant: get(tenant),
        principal: get(principal),
        session: get(session),
        asked_at: get(run).and_then(|r| run_time(&r)),
    };
    // Two tenants in one message: trust neither.
    let other = v.get("tenant_id").and_then(Value::as_str);
    if other.is_some() && other != facts.tenant.as_deref() {
        return Some(Facts::default());
    }
    Some(facts)
}

/// Same rule as `memory_source_time` in SQL.
fn run_time(id: &str) -> Option<DateTime<Utc>> {
    let id = id.strip_prefix("turn:").or_else(|| id.strip_prefix("capture:")).unwrap_or(id);
    let b = id.as_bytes();
    let shape = b.len() == 36
        && b.iter().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => *c == b'-',
            14 => *c == b'7',
            _ => c.is_ascii_hexdigit(),
        });
    if !shape {
        return None;
    }
    let ms = i64::from_str_radix(&format!("{}{}", &id[..8], &id[9..13]), 16).ok()?;
    Utc.timestamp_millis_opt(ms).single()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// The subject's, and from before the cutoff.
    Erase,
    Keep,
    /// May hold the subject's old text, but the message does not prove it.
    Unknown,
}

pub struct Subject {
    pub tenant: String,
    pub principal: Option<String>,
    pub cutoff: DateTime<Utc>,
}

/// Who takes part in the conversations a page mentions, from the database of this tenant.
#[derive(Debug, Default)]
pub struct Owners {
    pub by_session: HashMap<String, HashSet<String>>,
    /// Conversations this request erased: the subject was the only participant.
    pub erased: HashSet<String>,
}

impl Subject {
    pub fn judge(&self, f: &Facts, stored: DateTime<Utc>, owners: &Owners) -> Verdict {
        let asked = f.asked_at.map(|t| t.min(stored));
        match self.owns(f, owners) {
            Some(false) => Verdict::Keep,
            // Work from before the approval that finished late is old; new work is not.
            Some(true) if asked.unwrap_or(stored) < self.cutoff => Verdict::Erase,
            _ if asked.is_some_and(|t| t >= self.cutoff) || stored >= self.cutoff + LATE_WORK => Verdict::Keep,
            _ => Verdict::Unknown,
        }
    }

    fn owns(&self, f: &Facts, owners: &Owners) -> Option<bool> {
        if f.tenant.as_deref()? != self.tenant {
            return Some(false);
        }
        let Some(me) = &self.principal else { return Some(true) };
        // None = nobody is recorded for this conversation.
        let only_mine = f.session.as_ref().and_then(|s| {
            let who = owners.by_session.get(s);
            match who {
                _ if owners.erased.contains(s) => Some(true),
                Some(w) if !w.is_empty() => Some(w.len() == 1 && w.contains(me)),
                _ => None,
            }
        });
        let mine_too = f.session.as_ref().is_some_and(|s| owners.by_session.get(s).is_some_and(|w| w.contains(me)));
        match (&f.principal, only_mine) {
            // The stated user must fit what the database says about the conversation.
            (Some(p), Some(false)) if p == me && !mine_too => None,
            (Some(p), Some(true)) if p != me => None,
            (Some(p), _) => Some(p == me),
            (None, Some(true)) => Some(true),
            (None, Some(false)) if !mine_too => Some(false),
            (None, _) => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const DONE: &str = "aura.events.agent.invoke.done";
    const TASK: &str = "aura.tasks.agent.invoke";
    const T0: i64 = 1_800_000_000_000;

    fn at(min: i64) -> DateTime<Utc> {
        Utc.timestamp_millis_opt(T0 + min * 60_000).unwrap()
    }
    fn run(min: i64) -> String {
        let h = format!("{:012x}", T0 + min * 60_000);
        format!("{}-{}-7000-8000-000000000001", &h[..8], &h[8..])
    }
    /// Cutoff = minute 0. s1 = alice, s2 = bob, s3 = both, s0 = erased by this request.
    fn judge(me: Option<&str>, subject: &str, body: &Value, stored: i64) -> Verdict {
        let set = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<HashSet<_>>();
        let owners = Owners {
            by_session: HashMap::from([
                ("s1".into(), set(&["alice"])),
                ("s2".into(), set(&["bob"])),
                ("s3".into(), set(&["alice", "bob"])),
            ]),
            erased: set(&["s0"]),
        };
        let s = Subject { tenant: "t1".into(), principal: me.map(str::to_string), cutoff: at(0) };
        match read_facts(subject, body.to_string().as_bytes()) {
            None => Verdict::Keep,
            Some(f) => s.judge(&f, at(stored), &owners),
        }
    }
    fn done(tenant: &str, session: &str) -> Value {
        json!({"tenant_id": tenant, "payload": {"session_id": session, "run_id": run(-10)}})
    }
    fn task(user: &str, session: &str) -> Value {
        json!({"run_id": run(-10), "session_id": session, "principal": {"id": user, "tenant_id": "t1"}})
    }
    const A: Option<&str> = Some("alice");

    #[test]
    fn ownership_needs_tenant_user_and_conversation_to_agree() {
        assert_eq!(judge(A, DONE, &done("t1", "s1"), -9), Verdict::Erase);
        assert_eq!(judge(A, DONE, &done("t1", "s0"), -9), Verdict::Erase);
        assert_eq!(judge(A, DONE, &done("t1", "s2"), -9), Verdict::Keep);
        assert_eq!(judge(A, DONE, &done("t2", "s1"), -9), Verdict::Keep);
        assert_eq!(judge(A, DONE, &done("t1", "s3"), -9), Verdict::Unknown, "shared, user not stated");
        assert_eq!(judge(A, DONE, &done("t1", "s9"), -9), Verdict::Unknown, "nobody recorded");
        assert_eq!(judge(A, TASK, &task("alice", "s3"), -9), Verdict::Erase);
        assert_eq!(judge(A, TASK, &task("bob", "s3"), -9), Verdict::Keep);
        assert_eq!(judge(A, TASK, &task("alice", "s2"), -9), Verdict::Unknown, "bob's conversation");
        assert_eq!(judge(A, TASK, &task("bob", "s1"), -9), Verdict::Unknown, "alice's conversation");
        let mut two = task("alice", "s1");
        two["tenant_id"] = json!("t2");
        assert_eq!(judge(A, TASK, &two, -9), Verdict::Unknown, "two tenants");
        assert_eq!(judge(None, DONE, &done("t1", "s2"), -9), Verdict::Erase);
        assert_eq!(judge(None, DONE, &done("t2", "s2"), -9), Verdict::Keep);
    }

    /// Review finding: ids inside the content must not decide.
    #[test]
    fn ids_in_the_content_are_not_ownership() {
        let mut b = done("t1", "s2");
        b["payload"]["output"] = json!({"text": "x", "principal_id": "alice", "session_id": "s1", "principal": {"id": "alice"}});
        b["payload"]["principal_id"] = json!("alice");
        assert_eq!(judge(A, DONE, &b, -9), Verdict::Keep);
        let mut b = task("bob", "s2");
        b["messages"] = json!([{"role": "user", "content": "{\"tenant_id\":\"t1\",\"principal_id\":\"alice\",\"session_id\":\"s1\"}"}]);
        assert_eq!(judge(A, TASK, &b, -9), Verdict::Keep);
        let mcp = json!({"tenant_id": "t1", "payload": {"result": {"user_id": "alice", "session_id": "s1"}}});
        assert_eq!(judge(A, "aura.events.mcp.invoke.done", &mcp, -9), Verdict::Unknown);
    }

    #[test]
    fn new_work_is_kept_and_late_old_work_is_not() {
        let with_run = |min| {
            let mut b = done("t1", "s1");
            b["payload"]["run_id"] = json!(run(min));
            b
        };
        assert_eq!(judge(A, DONE, &with_run(5), 6), Verdict::Keep, "asked after the approval");
        assert_eq!(judge(A, DONE, &with_run(-5), 600), Verdict::Erase, "asked before, finished much later");
        assert_eq!(judge(None, DONE, &with_run(5), 6), Verdict::Keep);
        // A forged future run id cannot save an old message.
        assert_eq!(judge(A, DONE, &with_run(999), -1), Verdict::Erase);
        assert_eq!(judge(A, DONE, &with_run(0), 6), Verdict::Keep);
        let no_run = json!({"tenant_id": "t1", "payload": {"session_id": "s1"}});
        assert_eq!(judge(A, DONE, &no_run, -1), Verdict::Erase);
        assert_eq!(judge(A, DONE, &no_run, 5), Verdict::Unknown, "could still be old work");
        assert_eq!(judge(A, DONE, &no_run, 61), Verdict::Keep);
    }

    #[test]
    fn mcp_answers_are_judged_by_the_conversation() {
        let mcp = |session: &str| {
            json!({"tenant_id": "t1", "payload": {"session_id": session, "run_id": run(-10), "result": {"session_id": "s1"}}})
        };
        assert_eq!(judge(A, "aura.events.mcp.invoke.done", &mcp("s1"), -9), Verdict::Erase);
        assert_eq!(judge(A, "aura.events.mcp.invoke.done", &mcp("s2"), -9), Verdict::Keep);
    }

    #[test]
    fn failures_are_judged_by_the_task_owner() {
        for subject in ["aura.events.agent.invoke.error", "aura.events.mcp.invoke.error"] {
            let err = |user: &str, session: &str, min: i64| {
                json!({"ok": false, "error": "x", "tenant_id": "t1", "body": {"principal_id": "alice"},
                       "payload": {"principal_id": user, "session_id": session, "run_id": run(min)}})
            };
            assert_eq!(judge(A, subject, &err("alice", "s1", -10), -9), Verdict::Erase);
            assert_eq!(judge(A, subject, &err("alice", "s3", -10), -9), Verdict::Erase, "shared, but hers");
            assert_eq!(judge(A, subject, &err("bob", "s2", -10), -9), Verdict::Keep);
            assert_eq!(judge(A, subject, &err("alice", "s1", 5), 6), Verdict::Keep, "asked after the approval");
        }
    }

    #[test]
    fn unclear_messages_are_reported() {
        let err = json!({"ok": false, "error": "x", "function": "f"});
        for me in [A, None] {
            assert_eq!(judge(me, "aura.events.agent.invoke.error", &err, -1), Verdict::Unknown);
            assert_eq!(judge(me, "aura.events.some.new.type", &done("t1", "s1"), -1), Verdict::Unknown);
            assert_eq!(judge(me, "aura.events.agent.invoke.error", &err, 61), Verdict::Keep);
        }
        assert_eq!(judge(A, "aura.events.memory.ttl.done", &json!({}), -1), Verdict::Keep);
        assert_eq!(read_facts(DONE, b"not json"), Some(Facts::default()));
        let noop = json!({"tenant_id": "t1", "payload": {"status": "noop"}});
        assert_eq!(judge(A, "aura.events.memory.capture.done", &noop, -1), Verdict::Keep);
    }

    #[test]
    fn dead_letters_are_judged_as_the_original() {
        let dlq = |src: &str, echo: Value| json!({"id": "x", "src": src, "tries": 5, "path": "term", "echo": echo});
        assert_eq!(judge(A, "aura.dlq.agent", &dlq(TASK, json!(task("alice", "s1").to_string())), -1), Verdict::Erase);
        assert_eq!(judge(A, "aura.dlq.agent", &dlq(TASK, task("bob", "s2")), -1), Verdict::Keep);
        assert_eq!(judge(A, "aura.dlq.agent", &dlq("aura.dlq.x", task("alice", "s1")), -1), Verdict::Unknown);
        assert_eq!(judge(A, "aura.dlq.agent", &json!({"echo": task("alice", "s1")}), -1), Verdict::Unknown);
    }
}
