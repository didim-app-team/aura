//! Whose event is it? Events and queued tasks carry conversation text for up to 90 days.

use serde_json::Value;
use std::collections::HashSet;

/// Visits every stored message; deletes (overwriting) the ones `theirs` returns true for.
pub trait EventStore {
    fn sweep(&self, theirs: &mut dyn FnMut(&str, &[u8]) -> bool) -> Result<usize, String>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Verdict {
    Theirs,
    Other,
    /// May hold conversation text but does not say whose.
    Unknown,
}

pub struct Subject {
    pub tenant: String,
    pub principal: Option<String>,
    pub sessions: HashSet<String>,
}

/// Counts, ids and states only — no conversation text.
const NO_TEXT: &[&str] = &[
    "aura.events.compliance.",
    "aura.events.memory.ttl.",
    "aura.events.memory.object_gc.",
    "aura.events.control.",
    "aura.events.tasks.smoke.",
    "aura.tasks.compliance.",
];

#[derive(Default)]
struct Ids {
    tenants: HashSet<String>,
    principals: HashSet<String>,
    sessions: HashSet<String>,
}

fn collect(v: &Value, ids: &mut Ids) {
    match v {
        Value::Object(o) => {
            for (k, v) in o {
                let set = match k.as_str() {
                    "tenant_id" | "tenantId" => Some(&mut ids.tenants),
                    "principal_id" | "principalId" | "user_id" | "principal" => Some(&mut ids.principals),
                    "session_id" | "sessionId" | "thread_id" | "threadId" => Some(&mut ids.sessions),
                    _ => None,
                };
                if let Some(set) = set {
                    let id = v.as_str().or_else(|| v.get("id").and_then(Value::as_str));
                    set.extend(id.filter(|s| !s.is_empty()).map(str::to_string));
                }
                collect(v, ids);
            }
        }
        Value::Array(a) => a.iter().for_each(|v| collect(v, ids)),
        // DLQ envelopes and error events quote the original message as text.
        Value::String(s) if s.starts_with('{') => {
            if let Ok(v) = serde_json::from_str::<Value>(s) {
                collect(&v, ids);
            }
        }
        _ => {}
    }
}

impl Subject {
    pub fn judge(&self, topic: &str, body: &[u8]) -> Verdict {
        if NO_TEXT.iter().any(|p| topic.starts_with(p)) {
            return Verdict::Other;
        }
        let mut ids = Ids::default();
        match serde_json::from_slice::<Value>(body) {
            Ok(v) => collect(&v, &mut ids),
            Err(_) => return Verdict::Unknown,
        }
        if ids.tenants.is_empty() {
            // Session ids are unique, so one is enough even without a tenant.
            return if !ids.sessions.is_disjoint(&self.sessions) {
                Verdict::Theirs
            } else if ids.sessions.is_empty() {
                Verdict::Unknown
            } else {
                Verdict::Other
            };
        }
        if !ids.tenants.contains(&self.tenant) {
            return Verdict::Other;
        }
        let Some(p) = &self.principal else { return Verdict::Theirs };
        if ids.principals.contains(p) || !ids.sessions.is_disjoint(&self.sessions) {
            Verdict::Theirs
        } else if ids.principals.is_empty() && ids.sessions.is_empty() {
            Verdict::Unknown
        } else {
            Verdict::Other
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn judge(principal: Option<&str>, topic: &str, body: Value) -> Verdict {
        let s = Subject {
            tenant: "t1".into(),
            principal: principal.map(str::to_string),
            sessions: HashSet::from(["s1".to_string()]),
        };
        s.judge(topic, body.to_string().as_bytes())
    }
    const DONE: &str = "aura.events.agent.invoke.done";

    #[test]
    fn matches_by_session_or_principal_inside_the_tenant() {
        let u = Some("alice");
        assert_eq!(judge(u, DONE, json!({"tenant_id":"t1","payload":{"session_id":"s1"}})), Verdict::Theirs);
        assert_eq!(judge(u, DONE, json!({"tenant_id":"t1","payload":{"principal":{"id":"alice"}}})), Verdict::Theirs);
        assert_eq!(judge(u, DONE, json!({"tenant_id":"t1","payload":{"session_id":"s2"}})), Verdict::Other);
        // The same user name in another tenant is another person.
        assert_eq!(judge(u, DONE, json!({"tenant_id":"t2","payload":{"principal_id":"alice"}})), Verdict::Other);
        // Mentioning the name in the text is not ownership.
        assert_eq!(judge(u, DONE, json!({"tenant_id":"t1","payload":{"session_id":"s2","text":"alice"}})), Verdict::Other);
        assert_eq!(judge(None, DONE, json!({"tenant_id":"t1","payload":{}})), Verdict::Theirs);
    }

    #[test]
    fn unidentified_text_is_reported_not_guessed() {
        let u = Some("alice");
        let err = json!({"body":{"error":"…"},"error":"…","function":"f","ok":false});
        assert_eq!(judge(u, "aura.events.agent.invoke.error", err.clone()), Verdict::Unknown);
        assert_eq!(judge(None, "aura.events.agent.invoke.error", err), Verdict::Unknown);
        assert_eq!(judge(u, DONE, json!({"tenant_id":"t1","payload":{}})), Verdict::Unknown);
        assert_eq!(judge(u, "aura.events.memory.ttl.done", json!({})), Verdict::Other);
        let s = Subject { tenant: "t1".into(), principal: None, sessions: HashSet::new() };
        assert_eq!(s.judge(DONE, b"not json"), Verdict::Unknown);
    }

    #[test]
    fn quoted_original_message_is_read() {
        let echo = json!({"tenant_id":"t1","session_id":"s1"}).to_string();
        assert_eq!(judge(Some("alice"), "aura.dlq.agent", json!({"src":{"echo": echo}})), Verdict::Theirs);
    }
}
