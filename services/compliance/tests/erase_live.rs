//! compliance.erase against a real Postgres; S3 and NATS are fakes.
//! Ignored by default — run through `deploy/scripts/smoke-memory-lifecycle.sh` (throwaway database).

use aura_compliance_erase::events::EventStore;
use aura_compliance_erase::{process_next, DONE_SUBJECT, ERROR_SUBJECT, PARTIAL_SUBJECT};
use aura_memory::object_gc::ObjectStore;
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use aura_s3::{Object, Page, S3Error};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;

fn pg() -> SqlxClient {
    let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}

#[derive(Default)]
struct S3 {
    files: RefCell<BTreeMap<String, DateTime<Utc>>>,
    down: Cell<bool>,
}
impl S3 {
    fn put(&self, k: &str) {
        self.files.borrow_mut().insert(k.into(), Utc::now() - Duration::hours(1));
    }
    fn has(&self, k: &str) -> bool {
        self.files.borrow().contains_key(k)
    }
}
impl ObjectStore for S3 {
    fn list(&self, prefix: &str, _: Option<&str>, _: Option<&str>) -> Result<Page, S3Error> {
        let objects = self.files.borrow().iter().filter(|(k, _)| k.starts_with(prefix))
            .map(|(k, t)| Object { key: k.clone(), last_modified: *t, etag: "e".into() }).collect();
        Ok(Page { objects, ..Page::default() })
    }
    fn head(&self, k: &str) -> Result<Option<Object>, S3Error> {
        if self.down.get() {
            return Err(S3Error::Status(503));
        }
        Ok(self.files.borrow().get(k).map(|t| Object { key: k.into(), last_modified: *t, etag: "e".into() }))
    }
    fn delete_if_match(&self, k: &str, _: &str) -> Result<(), S3Error> {
        self.files.borrow_mut().remove(k);
        Ok(())
    }
}
#[derive(Default)]
struct Events(RefCell<Vec<(&'static str, Value)>>);
impl EventStore for Events {
    fn sweep(&self, theirs: &mut dyn FnMut(&str, &[u8]) -> bool) -> Result<usize, String> {
        let mut v = self.0.borrow_mut();
        let before = v.len();
        v.retain(|(t, b)| !theirs(t, b.to_string().as_bytes()));
        Ok(before - v.len())
    }
}

struct T {
    c: SqlxClient,
    id: String,
    s3: S3,
    ev: Events,
}
impl T {
    fn new() -> Self {
        let mut c = pg();
        c.query("DELETE FROM job_runs", &[]).unwrap();
        Self { c, id: uuid::Uuid::now_v7().to_string(), s3: S3::default(), ev: Events::default() }
    }
    fn q(&mut self, sql: &str) -> Vec<Value> {
        self.try_q(sql).unwrap_or_else(|e| panic!("{sql}: {e}"))
    }
    /// `{t}` = tenant id; each `;;`-separated part is one statement of the same transaction.
    fn try_q(&mut self, sql: &str) -> Result<Vec<Value>, String> {
        let sql = sql.replace("{t}", &self.id);
        with_tenant_tx(&mut self.c, &self.id, |c| {
            let mut last = vec![];
            for s in sql.split(";;").filter(|s| !s.trim().is_empty()) {
                last = c.query(s, &[])?;
            }
            Ok(last)
        })
        .map_err(|e| e.to_string())
    }
    fn n(&mut self, from: &str) -> i64 {
        self.q(&format!("SELECT count(*) AS n FROM {from}"))[0]["n"].as_i64().unwrap()
    }
    fn file(&self, name: &str) -> String {
        format!("tenants/{}/refs/{name}", self.id)
    }
    /// One conversation: chat, memories (one without a user), topic, graph, checkpoint, feedback.
    fn chat(&mut self, user: &str, s: &str, names: (&str, &str), file: &str) {
        let (a, b) = names;
        self.q(&format!("
            INSERT INTO memory_chat_sessions (tenant_id, session_id, principal_id, agent_name, agent_version, title)
              VALUES ('{{t}}', '{s}', '{user}', 'a', '1', 'x');;
            INSERT INTO memory_chat_messages (tenant_id, session_id, principal_id, turn_id, idx, role, content)
              VALUES ('{{t}}', '{s}', '{user}', 't1', 0, 'user', 'x');;
            INSERT INTO memory_topic_summaries (tenant_id, session_id, topic_title) VALUES ('{{t}}', '{s}', 'x');;
            INSERT INTO memory_items (tenant_id, memory_type, content, session_id) VALUES ('{{t}}', 'episodic', 'x', '{s}');;
            INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id, metadata)
              VALUES ('{{t}}', 'semantic', 'x', '{s}', '{user}', '{{\"content_ref\": {{\"key\": \"tenants/{{t}}/refs/{file}\"}}}}');;
            INSERT INTO memory_audit (tenant_id, item_id, action)
              SELECT tenant_id, id, 'x' FROM memory_items WHERE session_id = '{s}';;
            INSERT INTO memory_nodes (tenant_id, entity_type, name, item_id)
              SELECT '{{t}}', 'p', x, (SELECT id FROM memory_items WHERE session_id = '{s}' AND memory_type = 'semantic')
              FROM unnest(ARRAY['{a}', '{b}']) x
              ON CONFLICT (tenant_id, entity_type, name) DO UPDATE SET item_id = EXCLUDED.item_id;;
            INSERT INTO memory_edges (tenant_id, source_node_id, target_node_id, relation_type, props)
              SELECT '{{t}}', (SELECT id FROM memory_nodes WHERE name = '{a}'), (SELECT id FROM memory_nodes WHERE name = '{b}'),
                     'knows', '{{\"session_id\": \"{s}\"}}';;
            INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind)
              VALUES ('{{t}}', 'r-{s}', '{s}', '{user}', 0, 'turn');;
            INSERT INTO control_attachments (tenant_id, object_key, principal_id)
              VALUES ('{{t}}', 'tenants/{{t}}/refs/{file}', '{user}')"));
        let f = self.file(file);
        self.s3.put(&f);
        self.ev.0.borrow_mut().push(("aura.events.agent.invoke.done",
            json!({"tenant_id": self.id, "payload": {"session_id": s, "output": {"text": "x"}}})));
    }
    fn request(&mut self, user: Option<&str>, status: &str) -> String {
        let (scope, p) = user.map_or(("tenant", "NULL".into()), |u| ("user", format!("'{u}'")));
        let r = self.q(&format!("INSERT INTO compliance_requests
              (tenant_id, scope, principal_id, subject_hash, status, requested_by, approved_at)
              VALUES ('{{t}}', '{scope}', {p}, 'h', '{status}', 'ops', clock_timestamp())
              RETURNING request_id::text AS id"))[0]["id"].as_str().unwrap().to_string();
        self.q(&format!("INSERT INTO job_runs (job, state, ref) VALUES ('compliance.erase', 'queued',
              '{{\"tenant_id\": \"{{t}}\", \"request_id\": \"{r}\"}}')"));
        r
    }
    fn step(&mut self) -> Option<String> {
        process_next(&mut self.c, &self.s3, &self.ev, 0).unwrap()
    }
    fn result(&mut self, r: &str) -> Value {
        self.q(&format!("SELECT status, report, principal_id FROM compliance_requests WHERE request_id = '{r}'"))[0].clone()
    }
    fn event(&mut self) -> Value {
        self.c.query("SELECT state, event_subject, event_body FROM job_runs", &[]).unwrap()[0].clone()
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn user_erase_is_complete_and_leaves_others_alone() {
    let mut t = T::new();
    t.chat("alice", "s-alice", ("Alice", "Shared Corp"), "alice");
    t.chat("bob", "s-bob", ("Bob", "Shared Corp"), "bob");
    let r = t.request(Some("alice"), "approved");
    t.q("INSERT INTO compliance_requests (tenant_id, scope, principal_id, subject_hash, requested_by) VALUES ('{t}', 'user', 'alice', 'h', 'ops')");
    assert!(t.step().unwrap().contains("pass 1 done"));
    assert_eq!(t.result(&r)["status"], "running", "one pass is not a verdict");
    // Used after the first pass, with a URL issued before the approval.
    let alice_file = t.file("alice");
    assert!(!t.s3.has(&alice_file));
    t.s3.put(&alice_file);
    let line = t.step().unwrap();
    assert!(line.contains("completed"), "{line}");
    assert!(!t.s3.has(&alice_file));

    for table in ["memory_chat_sessions", "memory_chat_messages", "memory_topic_summaries", "agent_checkpoints", "memory_edges"] {
        assert_eq!(t.n(table), 1, "{table}: only bob's is left");
    }
    assert_eq!((t.n("memory_items"), t.n("memory_audit"), t.n("control_attachments")), (2, 2, 1));
    // The node both talked about stays for bob; alice's own name goes.
    let nodes = t.q("SELECT string_agg(name, ',' ORDER BY name) AS n FROM memory_nodes")[0]["n"].clone();
    assert_eq!(nodes, "Bob,Shared Corp");
    assert!(t.s3.has(&t.file("bob")));
    assert_eq!(t.ev.0.borrow().len(), 1);
    assert_eq!(t.n("compliance_requests"), 1, "an unapproved plan must not keep naming her");
    let res = t.result(&r);
    assert_eq!((&res["principal_id"], &res["report"]["left"]), (&Value::Null, &json!({})));
    let e = t.event();
    assert_eq!((&e["state"], &e["event_subject"]), (&json!("succeeded"), &json!(DONE_SUBJECT)));
    assert!(!e["event_body"].to_string().contains("alice"));
    assert!(t.step().is_none());

    // A capture still in flight cannot bring the conversation back; a new conversation works.
    let write = |s: &str| format!("INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id) VALUES ('{{t}}', 'short_term', 'x', '{s}', 'alice')");
    assert!(t.try_q(&write("s-alice")).unwrap_err().contains("session_erased"));
    t.q(&write("s-alice-new"));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn anything_left_makes_it_partial() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    // Someone else uses alice's file, and joined one of her conversations.
    t.chat("alice", "s2", ("C", "D"), "two");
    t.q("INSERT INTO memory_items (tenant_id, memory_type, content, principal_id, metadata) VALUES ('{t}', 'long_term', 'x', 'bob', '{\"content_ref\": {\"key\": \"tenants/{t}/refs/alice\"}}');;
         INSERT INTO memory_chat_messages (tenant_id, session_id, principal_id, turn_id, idx, role, content) VALUES ('{t}', 's2', 'bob', 't2', 0, 'user', 'x');;
         INSERT INTO memory_items (tenant_id, memory_type, content) VALUES ('{t}', 'long_term', 'x');;
         INSERT INTO memory_items (tenant_id, memory_type, content, principal_id, metadata) VALUES ('{t}', 'long_term', 'x', 'alice', '{\"content_ref\": {\"key\": \"tenants/{t}/refs/enc\", \"enc\": {\"alg\": \"x\"}}}');;
         INSERT INTO control_principals (tenant_id, principal_id, display_name) VALUES ('{t}', 'alice', 'Alice');;
         INSERT INTO memory_audit (tenant_id, item_id, action) VALUES ('{t}', gen_random_uuid(), 'x');;
         INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id) VALUES ('{t}', 'alice', 'x', 'x', 'x')");
    let stray = t.file("nobody");
    t.s3.put(&stray);
    t.ev.0.borrow_mut().push(("aura.events.agent.invoke.error", json!({"error": "x"})));
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    let res = t.result(&r);
    assert_eq!(res["status"], "partial");
    let left = &res["report"]["left"];
    for k in ["account_records", "audit_records", "shared_sessions", "shared_files", "attachments",
        "encrypted_refs", "unowned_audit", "unowned_items", "unowned_files", "unidentified_events"] {
        assert_eq!(left[k], 1, "{k}: {left}");
    }
    assert_eq!(t.event()["event_subject"], PARTIAL_SUBJECT);
    // Not deleted: the account, other people's rows and files, things nobody can attribute.
    assert_eq!((t.n("control_principals"), t.n("memory_chat_messages")), (1, 1));
    assert!(t.s3.has(&t.file("alice")) && t.s3.has(&stray));
    assert_eq!(t.n("memory_chat_messages WHERE principal_id = 'alice'"), 0);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn only_approved_requests_run() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    t.request(Some("alice"), "planned");
    assert!(t.step().unwrap().contains("request_not_approved"));
    assert_eq!(t.event()["event_subject"], ERROR_SUBJECT);
    // A forged job row pointing at another tenant's request finds nothing.
    t.c.query("DELETE FROM job_runs", &[]).unwrap();
    let r = t.request(Some("alice"), "approved");
    t.c.query(&format!("UPDATE job_runs SET ref = jsonb_build_object('tenant_id', '{}', 'request_id', '{r}')", uuid::Uuid::now_v7()), &[]).unwrap();
    assert!(t.step().unwrap().contains("request_not_found"));
    assert_eq!((t.n("memory_items"), t.s3.files.borrow().len()), (2, 1));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn s3_outage_is_retried_and_finished_later() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    let r = t.request(Some("alice"), "approved");
    t.s3.down.set(true);
    assert!(t.step().unwrap().contains("retry in 2 min"));
    assert!(t.step().is_none(), "waits for its turn");
    assert_eq!(t.result(&r)["status"], "approved");
    t.s3.down.set(false);
    // Rows are gone already; the marked file is what the retry must still find.
    for _ in 0..2 {
        t.c.query("UPDATE job_runs SET not_before = now()", &[]).unwrap();
        t.step();
    }
    assert_eq!(t.result(&r)["status"], "completed");
    assert!(t.s3.files.borrow().is_empty());
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_worker_that_died_is_picked_up_and_failure_is_final_after_8() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    let r = t.request(Some("alice"), "approved");
    t.c.query("UPDATE job_runs SET state = 'running', attempts = 1, lease_until = now() + interval '1 hour'", &[]).unwrap();
    assert!(t.step().is_none(), "leased to a living worker");
    t.c.query("UPDATE job_runs SET lease_until = now() - interval '1 second', attempts = 7", &[]).unwrap();
    t.s3.down.set(true);
    assert!(t.step().unwrap().contains("failed"));
    assert_eq!((t.result(&r)["status"].clone(), t.event()["event_subject"].clone()), (json!("failed"), json!(ERROR_SUBJECT)));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn tenant_erase_takes_every_user_and_unrecorded_files() {
    let mut other = T::new();
    other.chat("alice", "s1", ("A", "B"), "alice");
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    t.chat("bob", "s2", ("B", "C"), "bob");
    t.q("INSERT INTO memory_items (tenant_id, memory_type, content) VALUES ('{t}', 'long_term', 'x')");
    let orphans = "INSERT INTO memory_audit (tenant_id, item_id, action) VALUES ('{t}', gen_random_uuid(), 'x');;
         INSERT INTO memory_nodes (tenant_id, entity_type, name) VALUES ('{t}', 'p', 'Alone'), ('{t}', 'p', 'X'), ('{t}', 'p', 'Y');;
         INSERT INTO memory_edges (tenant_id, source_node_id, target_node_id, relation_type)
           SELECT '{t}', a.id, b.id, 'r' FROM memory_nodes a, memory_nodes b WHERE a.name = 'X' AND b.name = 'Y'";
    t.q(orphans);
    // The approval's own audit row names nobody.
    t.q("INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id) VALUES ('{t}', 'ops', 'erasure.approve', 'compliance_requests', 'r')");
    let stray = t.file("nobody");
    t.s3.put(&stray);
    let r = t.request(None, "approved");
    t.step();
    t.step();
    assert_eq!(t.result(&r)["status"], "completed", "{}", t.result(&r));
    for table in ["memory_items", "memory_audit", "memory_chat_messages", "memory_nodes", "memory_edges", "control_attachments"] {
        assert_eq!(t.n(table), 0, "{table}");
    }
    assert!(t.s3.files.borrow().is_empty());
    assert_eq!(other.n("memory_items"), 2, "another tenant with the same user and session names");
}

/// More than one batch of conversations, and data written after the approval stays.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn many_sessions_and_the_cutoff() {
    let mut t = T::new();
    t.q("INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id) SELECT '{t}', 'episodic', 'x', 's' || g, 'alice' FROM generate_series(1, 450) g;;
         INSERT INTO memory_items (tenant_id, memory_type, content, principal_id) SELECT '{t}', 'episodic', 'x', 'alice' FROM generate_series(1, 1500) g");
    // One file used from two batches is not "shared with someone else".
    let f = t.file("twice");
    t.s3.put(&f);
    t.q("UPDATE memory_items SET metadata = '{\"content_ref\": {\"key\": \"tenants/{t}/refs/twice\"}}' WHERE session_id IN ('s1', 's99')");
    let r = t.request(Some("alice"), "approved");
    t.q("INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id) VALUES ('{t}', 'episodic', 'x', 'later', 'alice')");
    t.step();
    assert_eq!(t.n("memory_items"), 1);
    t.step();
    let res = t.result(&r);
    assert_eq!(res["status"], "completed", "{res}");
    assert!(!t.s3.has(&f));
    assert_eq!((&res["report"]["pass_1"]["sessions"], &res["report"]["pass_1"]["memory_items"]), (&json!(450), &json!(1950)));
}
