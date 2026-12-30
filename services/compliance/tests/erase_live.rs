//! compliance.erase against a real Postgres; S3, NATS and K8s are fakes.
//! Ignored by default — run through `deploy/scripts/smoke-memory-lifecycle.sh` (throwaway database).

use aura_compliance_erase::erase_log::{subject_hash, EraseLog, Record};
use aura_compliance_erase::events::{EventStore, Message};
use aura_compliance_erase::reerase;
use aura_compliance_erase::secrets::{personal_secret_name, SecretStore};
use aura_compliance_erase::{not_checked_policy, process_next, DONE_SUBJECT, ERROR_SUBJECT, PARTIAL_SUBJECT};
use aura_memory::archive::{run_archive, ArchiveStore};
use aura_memory::archive_file::{decode, text};
use aura_memory::checkpoint_ttl::run_checkpoint_ttl;
use aura_memory::object_gc::ObjectStore;
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use aura_s3::{Object, Page, S3Error};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashSet};

fn pg() -> SqlxClient {
    let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}

#[derive(Default)]
struct S3 {
    files: RefCell<BTreeMap<String, DateTime<Utc>>>,
    bodies: RefCell<BTreeMap<String, Vec<u8>>>,
    down: Cell<bool>,
    refuse_put: Cell<bool>,
    /// Another worker takes over while this one talks to S3.
    steal: Cell<bool>,
}
impl S3 {
    fn put(&self, k: &str) {
        self.files.borrow_mut().insert(k.into(), Utc::now() - Duration::hours(48));
    }
    fn has(&self, k: &str) -> bool {
        self.files.borrow().contains_key(k)
    }
}
impl ObjectStore for S3 {
    fn list(&self, prefix: &str, delimiter: Option<&str>, _: Option<&str>) -> Result<Page, S3Error> {
        if delimiter.is_some() {
            return Ok(Page::default()); // the archive job's cleanup; not needed here
        }
        let objects = self.files.borrow().iter().filter(|(k, _)| k.starts_with(prefix))
            .map(|(k, t)| Object { key: k.clone(), last_modified: *t, etag: "e".into() }).collect();
        Ok(Page { objects, ..Page::default() })
    }
    fn head(&self, k: &str) -> Result<Option<Object>, S3Error> {
        if self.down.get() {
            return Err(S3Error::Status(503));
        }
        if self.steal.take() {
            pg().query("UPDATE job_runs SET lease_token = gen_random_uuid(), attempts = attempts + 1", &[]).unwrap();
        }
        Ok(self.files.borrow().get(k).map(|t| Object { key: k.into(), last_modified: *t, etag: "e".into() }))
    }
    fn delete_if_match(&self, k: &str, _: &str) -> Result<(), S3Error> {
        self.files.borrow_mut().remove(k);
        Ok(())
    }
}
impl ArchiveStore for S3 {
    fn put(&self, k: &str, body: &[u8]) -> Result<(), S3Error> {
        if self.refuse_put.get() {
            return Err(S3Error::Status(503));
        }
        S3::put(self, k);
        self.bodies.borrow_mut().insert(k.into(), body.to_vec());
        Ok(())
    }
    fn get(&self, k: &str) -> Result<Vec<u8>, S3Error> {
        if !self.has(k) {
            return Err(S3Error::Status(404));
        }
        Ok(self.bodies.borrow().get(k).cloned().unwrap_or_default())
    }
}
type Stored = (&'static str, DateTime<Utc>, Value);
/// One stream, two messages per page; sequence = position + 1.
#[derive(Default)]
struct Events {
    all: RefCell<Vec<Option<Stored>>>,
    reads: RefCell<Vec<u64>>,
    broken_at: Cell<u64>,
}
impl Events {
    fn add(&self, subject: &'static str, hours_ago: i64, body: Value) {
        self.all.borrow_mut().push(Some((subject, Utc::now() - Duration::hours(hours_ago), body)));
    }
    fn left(&self) -> usize {
        self.all.borrow().iter().flatten().count()
    }
}
impl EventStore for Events {
    fn streams(&self) -> &'static [&'static str] {
        &["S"]
    }
    fn last_seq(&self, _: &str) -> Result<u64, String> {
        Ok(self.all.borrow().len() as u64)
    }
    fn read(&self, _: &str, from: u64, end: u64) -> Result<(Vec<Message>, Option<u64>), String> {
        if from == self.broken_at.get() {
            return Err("down".into());
        }
        self.reads.borrow_mut().push(from);
        let last = end.min(from + 1);
        let all = self.all.borrow();
        let page = (from..=last)
            .filter_map(|seq| all[seq as usize - 1].as_ref().map(|(s, t, b)| (seq, s, t, b)))
            .map(|(seq, s, t, b)| Message { seq, subject: s.to_string(), time: *t, data: b.to_string().into_bytes() });
        Ok((page.collect(), (last < end).then_some(last + 1)))
    }
    fn delete(&self, _: &str, seq: u64) -> Result<(), String> {
        self.all.borrow_mut()[seq as usize - 1] = None;
        Ok(())
    }
}
#[derive(Default)]
struct K8s {
    names: RefCell<HashSet<String>>,
    down: Cell<bool>,
}
impl SecretStore for K8s {
    fn delete(&self, name: &str) -> Result<(), String> {
        if self.down.get() {
            return Err("k8s_status:503".into());
        }
        self.names.borrow_mut().remove(name);
        Ok(())
    }
}
#[derive(Default)]
struct Log {
    records: RefCell<BTreeMap<String, Record>>,
    down: Cell<bool>,
}
impl EraseLog for Log {
    fn append(&self, r: &Record) -> Result<(), String> {
        if self.down.get() {
            return Err("s3_status:503".into());
        }
        let mut all = self.records.borrow_mut();
        let there = all.entry(r.key()).or_insert_with(|| r.clone());
        if there == r { Ok(()) } else { Err("erase_log_conflict".into()) }
    }
    fn read_all(&self) -> Result<Vec<Record>, String> {
        if self.down.get() {
            return Err("s3_status:503".into());
        }
        Ok(self.records.borrow().values().cloned().collect())
    }
}
/// A Gateway run id issued that many hours ago.
fn run_id(hours_ago: i64) -> String {
    let ms = (Utc::now() - Duration::hours(hours_ago)).timestamp_millis();
    let (h, r) = (format!("{ms:012x}"), uuid::Uuid::now_v7().to_string());
    format!("{}-{}-7{}", &h[..8], &h[8..], &r[15..])
}

struct T {
    c: SqlxClient,
    id: String,
    s3: S3,
    ev: Events,
    k8s: K8s,
    log: Log,
}
impl T {
    fn new() -> Self {
        let mut c = pg();
        c.query("DELETE FROM job_runs", &[]).unwrap();
        Self { c, id: tenant_id(), s3: S3::default(), ev: Events::default(), k8s: K8s::default(), log: Log::default() }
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
    /// Make everything stored so far 48 h old, i.e. older than an approval that is due now (25 h).
    fn age(&mut self) {
        for (table, cols) in [
            ("memory_chat_sessions", &["updated_at"][..]),
            ("memory_chat_messages", &["created_at"]),
            ("memory_topic_summaries", &["created_at", "updated_at"]),
            ("memory_items", &["created_at"]),
            ("memory_audit", &["created_at"]),
            ("memory_nodes", &["created_at"]),
            ("memory_edges", &["created_at"]),
            ("agent_checkpoints", &["created_at"]),
            ("control_attachments", &["created_at"]),
            ("control_user_secrets", &["updated_at"]),
        ] {
            let set: Vec<String> = cols.iter().map(|c| format!("{c} = now() - interval '48 hours'")).collect();
            self.q(&format!("UPDATE {table} SET {} WHERE {} > now() - interval '40 hours'", set.join(", "), cols[0]));
        }
    }
    /// One conversation, 48 h old: chat, memories (one without a user), topic, graph, checkpoint, feedback.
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
        self.age();
        let f = self.file(file);
        self.s3.put(&f);
        self.ev.add("aura.events.agent.invoke.done", 48,
            json!({"tenant_id": self.id, "payload": {"session_id": s, "run_id": run_id(48), "output": {"text": "x"}}}));
    }
    /// The same conversation goes on: one more turn asked `hours_ago`, stored now.
    fn turn(&mut self, user: &str, s: &str, hours_ago: i64, title: &str) -> Result<(), String> {
        let run = run_id(hours_ago);
        self.try_q(&format!("
            INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id, metadata)
              VALUES ('{{t}}', 'episodic', 'y', '{s}', '{user}', '{{\"turn_id\": \"turn:{run}\"}}');;
            INSERT INTO memory_nodes (tenant_id, entity_type, name) VALUES ('{{t}}', 'p', '{title}-1'), ('{{t}}', 'p', '{title}-2');;
            INSERT INTO memory_edges (tenant_id, source_node_id, target_node_id, relation_type, props)
              SELECT '{{t}}', a.id, b.id, 'knows', '{{\"session_id\": \"{s}\", \"turn_id\": \"turn:{run}\"}}'
              FROM memory_nodes a, memory_nodes b WHERE a.name = '{title}-1' AND b.name = '{title}-2';;
            INSERT INTO memory_topic_summaries (tenant_id, session_id, topic_title, summary_text, last_processed_turn_id)
              VALUES ('{{t}}', '{s}', '{title}', '{title}', 'turn:{run}');;
            UPDATE memory_chat_sessions SET summary = '{title}', updated_at = now() WHERE session_id = '{s}';;
            INSERT INTO memory_chat_messages (tenant_id, session_id, principal_id, turn_id, idx, role, content)
              VALUES ('{{t}}', '{s}', '{user}', 'turn:{run}', 0, 'user', '{title}');;
            INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind)
              VALUES ('{{t}}', '{run}', '{s}', '{user}', 0, 'turn')")).map(|_| ())
    }
    fn secret(&mut self, user: &str) -> String {
        let id = uuid::Uuid::now_v7().to_string();
        let name = personal_secret_name(&self.id, user, &id);
        self.q(&format!("INSERT INTO control_user_secrets (id, tenant_id, principal_id, name, k8s_name) VALUES ('{id}', '{{t}}', '{user}', '{id}', '{name}')"));
        self.k8s.names.borrow_mut().insert(name.clone());
        name
    }
    /// Approved 25 h ago: the grace period has just ended.
    fn request(&mut self, user: Option<&str>, status: &str) -> String {
        self.request_at(user, status, 25).unwrap()
    }
    fn request_at(&mut self, user: Option<&str>, status: &str, hours_ago: i64) -> Result<String, String> {
        let (scope, p) = user.map_or(("tenant", "NULL".into()), |u| ("user", format!("'{u}'")));
        let id = uuid::Uuid::now_v7().to_string();
        let hash = subject_hash(&id, user.unwrap_or(&self.id));
        let r = self.try_q(&format!("INSERT INTO compliance_requests
              (request_id, tenant_id, scope, principal_id, subject_hash, status, requested_by, approved_at, execute_after)
              VALUES ('{id}', '{{t}}', '{scope}', {p}, '{hash}', '{status}', 'ops', now() - interval '{hours_ago} hours',
                      now() - interval '{hours_ago} hours' + interval '24 hours')
              RETURNING request_id::text AS id"))?[0]["id"].as_str().unwrap().to_string();
        self.q(&format!("INSERT INTO job_runs (job, state, ref) VALUES ('compliance.erase', 'queued',
              '{{\"tenant_id\": \"{{t}}\", \"request_id\": \"{r}\"}}')"));
        Ok(r)
    }
    fn step(&mut self) -> Option<String> {
        process_next(&mut self.c, &self.s3, &self.ev, &self.k8s, &self.log, 0).unwrap()
    }
    fn result(&mut self, r: &str) -> Value {
        self.q(&format!("SELECT status, verification, report, principal_id FROM compliance_requests WHERE request_id = '{r}'"))[0].clone()
    }
    fn event(&mut self) -> Value {
        self.c.query("SELECT state, event_subject, event_body FROM job_runs", &[]).unwrap()[0].clone()
    }
    /// The Admin API and the event both tell what is not checked and how it is handled.
    fn assert_policy(&self, r: &str, subject: &str) {
        let (status, body) = admin(self, "GET", &format!("/v1/erasures/{r}"), Value::Null);
        assert_eq!(status, 200, "{body}");
        let report = &body["erasure"]["report"];
        assert_eq!(report["not_checked"], json!(["backups", "logs", "external_providers", "bundle_contents"]));
        assert_eq!(report["not_checked_policy"].as_object().map(|o| o.len()), Some(4), "{report}");
        assert_eq!(report["not_checked_policy"], not_checked_policy());
        let e = pg().query("SELECT event_subject, event_body FROM job_runs WHERE job = 'compliance.erase' AND ref ->> 'request_id' = $1 AND event_body IS NOT NULL", &[json!(r)]).unwrap();
        assert_eq!(e.len(), 1);
        assert_eq!(e[0]["event_subject"], subject);
        for k in ["not_checked", "not_checked_policy"] {
            assert_eq!(e[0]["event_body"]["payload"][k], report[k], "{k}");
        }
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_retained_result_carries_the_policy() {
    let mut t = T::new();
    t.q("INSERT INTO control_principals (tenant_id, principal_id, display_name) VALUES ('{t}', 'alice', 'Alice')");
    let r = t.request(Some("alice"), "approved");
    t.step().unwrap();
    t.step().unwrap();
    assert_eq!(t.result(&r)["verification"], "retained", "{}", t.result(&r));
    t.assert_policy(&r, PARTIAL_SUBJECT);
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
    assert!(line.contains(r#"verification={"#) && line.contains("clean"), "{line}");
    assert!(!t.s3.has(&alice_file));

    for table in ["memory_chat_sessions", "memory_chat_messages", "memory_topic_summaries", "agent_checkpoints", "memory_edges"] {
        assert_eq!(t.n(table), 1, "{table}: only bob's is left");
    }
    assert_eq!((t.n("memory_items"), t.n("memory_audit"), t.n("control_attachments")), (2, 2, 1));
    // The node both talked about stays for bob; alice's own name goes.
    let nodes = t.q("SELECT string_agg(name, ',' ORDER BY name) AS n FROM memory_nodes")[0]["n"].clone();
    assert_eq!(nodes, "Bob,Shared Corp");
    assert!(t.s3.has(&t.file("bob")));
    assert_eq!(t.ev.left(), 1);
    assert_eq!(t.n("compliance_requests"), 1, "an unapproved plan must not keep naming her");
    let res = t.result(&r);
    assert_eq!((&res["principal_id"], &res["status"], &res["verification"]), (&Value::Null, &json!("finished"), &json!("clean")));
    assert_eq!(res["report"]["execution"]["status"], "succeeded");
    assert!(res["report"]["not_checked"].as_array().unwrap().contains(&json!("backups")));
    let e = t.event();
    assert_eq!((&e["state"], &e["event_subject"]), (&json!("succeeded"), &json!(DONE_SUBJECT)));
    assert!(!e["event_body"].to_string().contains("alice"));
    t.assert_policy(&r, DONE_SUBJECT);
    assert!(t.step().is_none());

    // A late capture of an old turn cannot bring the conversation back; going on with it works.
    assert!(t.turn("alice", "s-alice", 30, "late").unwrap_err().contains("session_erased"));
    t.turn("alice", "s-alice", 0, "new").unwrap();
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn retained_unerased_and_unverifiable_are_told_apart() {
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
    t.age();
    let stray = t.file("nobody");
    t.s3.put(&stray);
    t.ev.add("aura.events.agent.invoke.error", 48, json!({"error": "x"}));
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    let res = t.result(&r);
    assert_eq!((&res["status"], &res["verification"]), (&json!("finished"), &json!("residual")));
    let v = &res["report"]["verification"];
    assert_eq!(v["retained"], json!({"account_records": 1, "audit_records": 1}));
    assert_eq!(v["not_erased"], json!({"attachments": 1, "shared_files": 1, "shared_sessions": 1}));
    // Two events: the error names nobody, and the shared conversation's answer does not say whose it is.
    assert_eq!(v["unverifiable"], json!({"unowned_audit": 1, "unowned_items": 1, "unowned_files": 1, "unidentified_events": 2}));
    assert_eq!(t.ev.left(), 2);
    assert_eq!(t.event()["event_subject"], PARTIAL_SUBJECT);
    t.assert_policy(&r, PARTIAL_SUBJECT);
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
    assert_eq!(t.result(&r)["status"], "running");
    t.s3.down.set(false);
    // Rows are gone already; the marked file is what the retry must still find.
    for _ in 0..2 {
        t.c.query("UPDATE job_runs SET not_before = now()", &[]).unwrap();
        t.step();
    }
    assert_eq!(t.result(&r)["verification"], "clean");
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
    t.assert_policy(&r, ERROR_SUBJECT);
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
    t.age();
    // The approval's own audit row names nobody.
    t.q("INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id) VALUES ('{t}', 'ops', 'erasure.approve', 'compliance_requests', 'r')");
    let stray = t.file("nobody");
    t.s3.put(&stray);
    let r = t.request(None, "approved");
    t.step();
    t.step();
    assert_eq!(t.result(&r)["verification"], "clean", "{}", t.result(&r));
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
    t.age();
    let r = t.request(Some("alice"), "approved");
    t.q("INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id) VALUES ('{t}', 'episodic', 'x', 'later', 'alice')");
    t.step();
    assert_eq!(t.n("memory_items"), 1);
    t.step();
    let res = t.result(&r);
    assert_eq!(res["verification"], "clean", "{res}");
    assert!(!t.s3.has(&f));
    let d = &res["report"]["execution"]["deleted"];
    assert_eq!((&d["sessions"], &d["memory_items"]), (&json!(450), &json!(1950)));
}

/// Review 2: nothing happens before the grace period ends, and a cancellation in it is final.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn grace_period_and_cancel() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    t.secret("alice");
    t.age();
    let r = t.request_at(Some("alice"), "approved", 23).unwrap();
    // Even if the job is due too early, the request itself still says no.
    assert!(t.step().unwrap().contains("grace period"));
    assert!(t.step().is_none(), "queued for later");
    assert_eq!(t.result(&r)["status"], "approved");
    t.q(&format!("UPDATE compliance_requests SET status = 'cancelled', principal_id = NULL WHERE request_id = '{r}'"));
    t.c.query("UPDATE job_runs SET not_before = now()", &[]).unwrap();
    assert!(t.step().unwrap().contains("cancelled"));
    assert_eq!(t.event()["state"], "cancelled");
    assert_eq!((t.n("memory_items"), t.n("control_user_secrets"), t.ev.left()), (2, 1, 1));
    assert_eq!((t.k8s.names.borrow().len(), t.s3.files.borrow().len()), (1, 1));
    let short = t.try_q("INSERT INTO compliance_requests (tenant_id, scope, subject_hash, status, requested_by, approved_at, execute_after)
        VALUES ('{t}', 'tenant', 'h', 'approved', 'ops', now(), now() + interval '23 hours')");
    assert!(short.unwrap_err().contains("chk_compliance_requests_grace"));
}

/// Review 3: the same conversation after the approval.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_conversation_that_goes_on_keeps_its_new_part() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    t.turn("alice", "s1", 2, "new").unwrap();
    // Asked before the approval, stored long after it.
    t.turn("alice", "s1", 26, "late").unwrap();
    for (run, stored) in [(2, 2), (26, 2), (2, 48)] {
        t.ev.add("aura.events.agent.invoke.done", stored, json!({"tenant_id": t.id, "payload": {"session_id": "s1", "run_id": run_id(run)}}));
    }
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    for (table, col) in [
        ("memory_chat_messages", "content"),
        ("memory_topic_summaries", "topic_title"),
        ("memory_chat_sessions", "title"),
        ("memory_chat_sessions", "summary"),
    ] {
        let rows = t.q(&format!("SELECT {col} AS v FROM {table}"));
        assert_eq!(rows, vec![json!({"v": "new"})], "{table}.{col}");
    }
    assert_eq!((t.n("memory_items"), t.n("memory_edges"), t.n("agent_checkpoints"), t.n("memory_nodes")), (1, 1, 1, 2));
    assert_eq!(t.ev.left(), 1, "only the event of the new turn");
    let res = t.result(&r);
    assert_eq!(res["verification"], "clean", "{res}");
}

/// Review 3: one summary must not span the approval.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn topics_are_split_at_the_approval() {
    use aura_memory::topic_summaries::LIST_TOPICS_BY_SESSION_SQL;
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    let topics = |t: &mut T, who: &str, hours: i64| {
        let id = t.id.clone();
        let p = [json!("s1"), json!(who), json!(format!("turn:{}", run_id(hours)))];
        with_tenant_tx(&mut t.c, &id, |c| c.query(LIST_TOPICS_BY_SESSION_SQL, &p)).unwrap().len()
    };
    assert_eq!(topics(&mut t, "alice", 0), 1, "no request: continue as usual");
    let r = t.request_at(Some("alice"), "approved", 1).unwrap();
    assert_eq!((topics(&mut t, "alice", 0), topics(&mut t, "alice", 2), topics(&mut t, "bob", 0)), (0, 1, 1));
    t.q(&format!("UPDATE compliance_requests SET status = 'cancelled' WHERE request_id = '{r}'"));
    assert_eq!(topics(&mut t, "alice", 0), 1);
    // A summary that already mixes both is kept and reported.
    t.q(&format!("UPDATE memory_topic_summaries SET last_processed_turn_id = 'turn:{}', updated_at = now()", run_id(1)));
    t.c.query("DELETE FROM job_runs", &[]).unwrap();
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    assert_eq!(t.result(&r)["report"]["verification"]["unverifiable"], json!({"mixed_topics": 1}));
}

/// Review 7.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn tenant_and_user_requests_exclude_each_other() {
    let mut t = T::new();
    let clash = "erasure_already_running";
    let a = t.request_at(Some("alice"), "approved", 0).unwrap();
    assert!(t.request_at(Some("alice"), "approved", 0).unwrap_err().contains(clash));
    assert!(t.request_at(None, "approved", 0).unwrap_err().contains(clash));
    let b = t.request_at(Some("bob"), "approved", 0).unwrap();
    t.q(&format!("UPDATE compliance_requests SET status = 'cancelled' WHERE request_id IN ('{a}', '{b}')"));
    t.request_at(None, "approved", 0).unwrap();
    assert!(t.request_at(Some("carol"), "approved", 0).unwrap_err().contains(clash));
    T::new().request_at(Some("carol"), "approved", 0).unwrap();

    // Both at once: exactly one wins, in every round.
    for _ in 0..10 {
        let id = uuid::Uuid::now_v7().to_string();
        let go = |user: Option<&'static str>| {
            let id = id.clone();
            std::thread::spawn(move || {
                let mut t = T { c: pg(), id, s3: S3::default(), ev: Events::default(), k8s: K8s::default(), log: Log::default() };
                t.request_at(user, "approved", 0).is_ok()
            })
        };
        let (x, y) = (go(None), go(Some("alice")));
        assert_eq!(u8::from(x.join().unwrap()) + u8::from(y.join().unwrap()), 1);
    }
}

/// Reviews 1 and 9: only the subject's own secrets, only in the erase stage, retried.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn personal_secrets_only() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    let (old, bob) = (t.secret("alice"), t.secret("bob"));
    // A row that names something else in the namespace, e.g. a shared secret.
    t.q("INSERT INTO control_user_secrets (tenant_id, principal_id, name, k8s_name) VALUES ('{t}', 'alice', 'odd', 'shared-{t}')");
    t.k8s.names.borrow_mut().insert(format!("shared-{}", t.id));
    t.age();
    let new = t.secret("alice");
    let r = t.request(Some("alice"), "approved");
    t.k8s.down.set(true);
    assert!(t.step().unwrap().contains("k8s_status:503"));
    assert_eq!(t.n("memory_items"), 0, "one store being down does not stop the rest");
    assert_eq!(t.n("control_user_secrets"), 4, "the row stays until the value is gone");
    t.k8s.down.set(false);
    for _ in 0..2 {
        t.c.query("UPDATE job_runs SET not_before = now()", &[]).unwrap();
        t.step();
    }
    let left = t.k8s.names.borrow().clone();
    assert_eq!(left, HashSet::from([bob, new, format!("shared-{}", t.id)]));
    assert!(!left.contains(&old));
    let v = t.result(&r)["report"]["verification"].clone();
    assert_eq!(v["not_erased"], json!({"personal_secrets": 1}));
}

/// Review 10: a worker that lost its lease stops, and streams are not read twice.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn lost_lease_and_stream_position() {
    let mut t = T::new();
    t.chat("alice", "s1", ("A", "B"), "alice");
    let r = t.request(Some("alice"), "approved");
    t.s3.steal.set(true);
    assert!(t.step().unwrap().contains("lost its lease"));
    let run = t.event();
    assert_eq!(run["state"], "running", "still the other worker's");
    assert_eq!(t.result(&r)["status"], "running");

    for i in 0..5 {
        t.ev.add("aura.events.agent.invoke.done", 40 - i, json!({"tenant_id": t.id, "payload": {"session_id": "s1"}}));
    }
    t.ev.broken_at.set(5);
    t.c.query("UPDATE job_runs SET lease_until = now() - interval '1 second'", &[]).unwrap();
    assert!(t.step().unwrap().contains("retry"));
    t.ev.broken_at.set(0);
    for _ in 0..2 {
        t.c.query("UPDATE job_runs SET not_before = now()", &[]).unwrap();
        t.step();
    }
    assert_eq!(*t.ev.reads.borrow(), vec![1, 3, 5], "no page is read twice, over retries and both passes");
    let res = t.result(&r);
    assert_eq!((&res["verification"], &res["report"]["execution"]["deleted"]["events"]), (&json!("clean"), &json!(6)));
}

/// Two cold months, moved to files by the real job. `(session, principal, content, refs file)`.
fn archived(t: &mut T, months: &[&str], rows: &[(&str, &str, &str, &str)]) {
    let or_null = |s: &str| if s.is_empty() { "NULL".into() } else { format!("'{s}'") };
    for m in months {
        t.c.query(&format!("CREATE TABLE memory_items_episodic_2016_{m} PARTITION OF memory_items_episodic
            FOR VALUES FROM ('2016-{m}-01') TO (timestamptz '2016-{m}-01' + interval '1 month')"), &[]).unwrap_or_default();
        for (session, who, content, file) in rows {
            let meta = if file.is_empty() { json!({}) } else { json!({"content_ref": {"key": t.file(file)}}) };
            t.q(&format!("INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id, metadata, created_at)
                VALUES ('{{t}}', 'episodic', '{content}', {}, {}, '{meta}', '2016-{m}-05')", or_null(session), or_null(who)));
        }
    }
    let r = run_archive(&mut t.c, &t.s3, Utc::now(), false, None).unwrap();
    assert_eq!(r.archived.len(), months.len(), "{r:?}");
}
impl T {
    fn archive_contents(&self) -> Vec<String> {
        let prefix = format!("tenants/{}/archive/", self.id);
        let files = self.s3.files.borrow();
        let mut out: Vec<String> = files.keys().filter(|k| k.starts_with(&prefix))
            .flat_map(|k| decode(self.s3.bodies.borrow()[k].clone()).unwrap())
            .map(|r| text(&r, "content").unwrap().to_string()).collect();
        out.sort();
        out
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn user_erase_takes_the_rows_out_of_the_archive() {
    let mut t = T::new();
    t.chat("alice", "s-live", ("A", "B"), "live");
    for f in ["mine", "both", "bobs"] {
        let f = t.file(f);
        t.s3.put(&f);
    }
    archived(&mut t, &["01", "02"], &[
        ("s-old", "alice", "mine", "mine"),
        ("s-old", "", "nobody-named-but-alice-only", "both"),
        ("s-live", "", "nobody-named-known-from-pg", ""),
        ("s-shared", "alice", "mine-shared", ""),
        ("s-shared", "", "keep-shared", ""),
        ("s-shared", "bob", "keep-bob", "bobs"),
        ("s-bob", "bob", "keep-bob2", "both"),
        ("", "", "keep-unowned", ""),
    ]);
    t.q("INSERT INTO memory_nodes (tenant_id, entity_type, name, item_id) VALUES ('{t}', 'p', 'Old Alice', gen_random_uuid())");
    let id = {
        let files = t.s3.bodies.borrow();
        let rows = files.iter().filter(|(k, _)| k.contains(&t.id)).flat_map(|(_, b)| decode(b.clone()).unwrap()).collect::<Vec<_>>();
        text(rows.iter().find(|r| text(r, "content") == Some("mine")).unwrap(), "id").unwrap().to_string()
    };
    t.q(&format!("UPDATE memory_nodes SET item_id = '{id}' WHERE name = 'Old Alice'"));
    assert_eq!(t.archive_contents().len(), 16);
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    let kept: Vec<String> = ["keep-bob", "keep-bob2", "keep-shared", "keep-unowned"].iter().flat_map(|c| [c.to_string(), c.to_string()]).collect();
    assert_eq!(t.archive_contents(), kept);
    // Her file goes, also one that only an archived row named; files bob's rows point to stay.
    assert_eq!(["mine", "both", "bobs", "live"].map(|f| t.s3.has(&t.file(f))), [false, true, true, false]);
    assert_eq!(t.n("memory_nodes WHERE name = 'Old Alice'"), 0);
    assert_eq!((t.n("memory_archive_files"), t.n("memory_archive_files WHERE state = 'archived'")), (2, 2));
    let v = t.result(&r)["report"].clone();
    assert_eq!(v["verification"]["not_erased"], json!({"shared_files": 1, "shared_sessions": 1}), "{v}");
    assert_eq!(v["verification"]["unverifiable"], json!({"unowned_archived_items": 2}));
    assert_eq!(v["execution"]["deleted"]["memory_items"], 2 + 8);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn archive_erase_survives_an_outage_and_bad_files_are_never_clean() {
    let mut t = T::new();
    archived(&mut t, &["03"], &[("s", "alice", "mine", ""), ("s2", "bob", "keep", "")]);
    let r = t.request(Some("alice"), "approved");
    t.s3.refuse_put.set(true);
    assert!(t.step().unwrap().contains("s3_status:503"));
    assert_eq!(t.archive_contents(), ["keep", "mine"], "nothing half done");
    t.s3.refuse_put.set(false);
    // An object nobody recorded: cannot be read as an archive, so it is reported, not deleted.
    let stranger = format!("tenants/{}/archive/stranger", t.id);
    let wake = "UPDATE job_runs SET not_before = now()";
    t.q(wake);
    t.step();
    assert_eq!(t.archive_contents(), ["keep"]);
    t.s3.put(&stranger);
    t.step();
    assert_eq!(t.result(&r)["report"]["verification"]["not_erased"], json!({"archive_files": 1}));
    assert!(t.s3.has(&stranger));

    // A recorded file with other bytes than were written: the request must not end as done.
    let key = t.q("SELECT object_key FROM memory_archive_files")[0]["object_key"].as_str().unwrap().to_string();
    t.s3.bodies.borrow_mut().get_mut(&key).unwrap()[9] ^= 1;
    t.c.query("DELETE FROM job_runs", &[]).unwrap();
    t.request(Some("bob"), "approved");
    assert!(t.step().unwrap().contains("archive_file_hash_mismatch"));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn tenant_erase_empties_the_archive() {
    let mut t = T::new();
    let f = t.file("x");
    t.s3.put(&f);
    archived(&mut t, &["04", "05"], &[("s", "alice", "a", "x"), ("", "", "b", "")]);
    let r = t.request(None, "approved");
    t.step();
    t.step();
    assert!(t.archive_contents().is_empty() && !t.s3.has(&f));
    assert_eq!((t.n("memory_archive_files"), t.n("memory_content_refs")), (0, 0));
    assert_eq!(t.result(&r)["verification"], "clean");
}

/// Unique, and of a UUID version the Admin API accepts for tenants (1-5).
fn tenant_id() -> String {
    let mut id = uuid::Uuid::now_v7().to_string();
    id.replace_range(14..15, "4");
    id
}

/// The real control-admin process (`services/control/admin-entrypoint.js`), started by the smoke script
/// on the same database.
fn admin(t: &T, method: &str, path: &str, body: Value) -> (u16, Value) {
    let url = std::env::var("AURA_ADMIN_URL").expect("AURA_ADMIN_URL: run through smoke-memory-lifecycle.sh");
    let req = ureq::request(method, &format!("{url}{path}"))
        .set("authorization", "Bearer smoke")
        .set("x-aura-tenant-id", &t.id);
    let res = if method == "GET" { req.call() } else { req.send_json(body) };
    let res = match res {
        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
        Err(e) => panic!("{path}: {e}"),
    };
    (res.status(), res.into_json().unwrap())
}

/// alice left two years ago: nothing in PG names her, only the archive does.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn someone_who_is_only_in_the_archive_can_be_erased_through_the_admin_api() {
    let mut t = T::new();
    for f in ["mine", "bobs"] {
        let f = t.file(f);
        t.s3.put(&f);
    }
    archived(&mut t, &["06", "07"], &[
        ("s-old", "alice", "mine", "mine"),
        ("s-old", "", "nobody-named-but-alice-only", ""),
        ("s-shared", "alice", "mine-shared", ""),
        ("s-shared", "", "keep-shared", ""),
        ("s-shared", "bob", "keep-bob", "bobs"),
        ("", "unknown", "keep-unknown", ""),
    ]);
    assert_eq!(t.n("memory_items") + t.n("memory_chat_sessions") + t.n("control_principals"), 0);
    let ask = |who: &str| json!({"scope": "user", "principal_id": who});

    // A typo, and the placeholder for "nobody known", are still nobody. Neither is another tenant's alice.
    for who in ["alcie", "unknown"] {
        assert_eq!(admin(&t, "POST", "/v1/erasures", ask(who)), (404, json!({"error": "principal_not_found"})));
    }
    let other = T::new();
    assert_eq!(admin(&other, "POST", "/v1/erasures", ask("alice")).0, 404);

    let (status, plan) = admin(&t, "POST", "/v1/erasures", ask("alice"));
    assert_eq!(status, 201, "{plan}");
    assert_eq!(plan["erasure"]["plan"]["erase"]["archived_items"], 4);
    let id = plan["erasure"]["request_id"].as_str().unwrap().to_string();
    let path = format!("/v1/erasures/{id}");
    assert_eq!(admin(&t, "POST", &format!("{path}/approve"), json!({"confirm": "alcie"})).0, 400);
    assert_eq!(admin(&t, "POST", &format!("{path}/approve"), json!({"confirm": "alice"})).0, 202);
    assert!(t.step().is_none(), "nothing happens in the grace period");
    assert_eq!(t.archive_contents().len(), 12);

    // The clock is the only thing the test replaces.
    t.q(&format!("UPDATE compliance_requests SET approved_at = approved_at - interval '25 hours',
                  execute_after = execute_after - interval '25 hours' WHERE request_id = '{id}';;
                  UPDATE job_runs SET not_before = now() WHERE job = 'compliance.erase'"));
    t.step().unwrap();
    t.step().unwrap();
    let mut kept: Vec<&str> = [["keep-bob"; 2], ["keep-shared"; 2], ["keep-unknown"; 2]].concat();
    kept.sort();
    assert_eq!(t.archive_contents(), kept);
    assert!(!t.s3.has(&t.file("mine")) && t.s3.has(&t.file("bobs")));
    let done = admin(&t, "GET", &path, Value::Null).1["erasure"].clone();
    assert_eq!((&done["status"], &done["principal_id"]), (&json!("finished"), &Value::Null));
    t.assert_policy(&id, PARTIAL_SUBJECT);
    let v = &done["report"]["verification"];
    assert_eq!(v["not_erased"], json!({"shared_sessions": 1}), "{done}");
    assert_eq!(v["unverifiable"], json!({"unowned_archived_items": 2}));
    // Nothing names her any more; bob can still be found the same way.
    assert_eq!(t.n("memory_archive_subjects WHERE principal_id <> 'bob'"), 0);
    assert_eq!(admin(&t, "POST", "/v1/erasures", ask("alice")).0, 404);
    assert_eq!(admin(&t, "POST", "/v1/erasures", ask("bob")).1["erasure"]["plan"]["erase"]["archived_items"], 2);
}

impl T {
    fn record(&self, user: Option<&str>, hours_ago: i64) -> Record {
        let id = uuid::Uuid::now_v7().to_string();
        let at = DateTime::from_timestamp_micros((Utc::now() - Duration::hours(hours_ago)).timestamp_micros()).unwrap();
        let r = Record {
            subject_hash: subject_hash(&id, user.unwrap_or(&self.id)),
            request_id: id,
            tenant_id: self.id.clone(),
            scope: if user.is_some() { "user" } else { "tenant" }.into(),
            approved_at: at,
            execute_after: at + Duration::hours(24),
        };
        self.log.append(&r).unwrap();
        r
    }
    fn hold(&mut self) {
        self.c.query("INSERT INTO job_runs (job, state, ref) VALUES ('compliance.reerase', 'queued', \
                      jsonb_build_object('backup_at', $1::text))", &[json!((Utc::now() - Duration::days(2)).to_rfc3339())]).unwrap();
    }
    fn reerase(&mut self) -> Result<reerase::Summary, String> {
        reerase::reerase(&mut self.c, (&self.s3, &self.ev, &self.k8s, &self.log), 90).map_err(|e| e.to_string())
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn the_erase_log_comes_before_any_deletion() {
    let mut t = T::new();
    t.chat("alice", "s-alice", ("Alice", "Corp"), "alice");
    let r = t.request(Some("alice"), "approved");
    t.log.down.set(true);
    assert!(t.step().unwrap().contains("waits for the erase log"));
    assert_eq!(t.n("memory_chat_messages"), 1);
    assert!(t.s3.has(&t.file("alice")));
    let run = t.c.query("SELECT state, attempts FROM job_runs", &[]).unwrap()[0].clone();
    assert_eq!((&run["state"], &run["attempts"]), (&json!("queued"), &json!(0)));
    t.log.down.set(false);
    t.c.query("UPDATE job_runs SET not_before = now()", &[]).unwrap();
    assert!(t.step().unwrap().contains("pass 1 done"));
    let logged = t.log.read_all().unwrap();
    assert_eq!(logged.len(), 1);
    assert_eq!((logged[0].request_id.as_str(), logged[0].subject_hash.clone()), (r.as_str(), subject_hash(&r, "alice")));
    assert!(t.step().unwrap().contains("finished"));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_restore_erases_again_with_the_original_approval() {
    let mut t = T::new();
    t.chat("alice", "s-alice", ("Alice", "Corp"), "alice");
    t.chat("bob", "s-bob", ("Bob", "Corp"), "bob");
    t.q("INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id) VALUES ('{t}', 'ops', 'x', 'y', 'carol')");
    let done = t.request(Some("bob"), "approved");
    t.q(&format!("UPDATE compliance_requests SET status = 'finished', verification = 'clean', principal_id = NULL WHERE request_id = '{done}'"));
    let row = t.q(&format!("SELECT approved_at, execute_after FROM compliance_requests WHERE request_id = '{done}'"))[0].clone();
    let time = |k: &str| DateTime::parse_from_rfc3339(row[k].as_str().unwrap()).unwrap().with_timezone(&Utc);
    t.log.append(&Record { request_id: done.clone(), tenant_id: t.id.clone(), scope: "user".into(),
        subject_hash: subject_hash(&done, "bob"), approved_at: time("approved_at"), execute_after: time("execute_after") }).unwrap();
    let carol = t.record(Some("carol"), 26);
    let alice = t.record(Some("alice"), 30);
    let nobody = t.record(Some("dave"), 28);
    t.hold();

    t.log.down.set(true);
    assert!(t.reerase().is_err());
    assert!(reerase::pending(&mut t.c).unwrap());
    t.log.down.set(false);

    let sum = t.reerase().unwrap();
    assert_eq!(sum.erased, vec![alice.request_id.clone(), carol.request_id.clone()]);
    assert_eq!(sum.finished_before, vec![done]);
    assert_eq!(sum.absent, vec![nobody.request_id]);
    assert!(!reerase::pending(&mut t.c).unwrap());
    let row = t.q(&format!("SELECT status, principal_id, approved_at, execute_after FROM compliance_requests WHERE request_id = '{}'", alice.request_id))[0].clone();
    assert_eq!((&row["status"], &row["principal_id"]), (&json!("finished"), &Value::Null));
    assert_eq!(DateTime::parse_from_rfc3339(row["approved_at"].as_str().unwrap()).unwrap(), alice.approved_at);
    assert_eq!(DateTime::parse_from_rfc3339(row["execute_after"].as_str().unwrap()).unwrap(), alice.execute_after);
    assert_eq!(t.n("memory_chat_messages WHERE principal_id = 'alice'"), 0);
    assert_eq!(t.n("memory_chat_messages WHERE principal_id = 'bob'"), 1);
    assert!(!t.s3.has(&t.file("alice")));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_half_done_request_in_the_backup_is_taken_up_again() {
    let mut t = T::new();
    t.chat("alice", "s-alice", ("Alice", "Corp"), "alice");
    let r = t.request(Some("alice"), "approved");
    assert!(t.step().unwrap().contains("pass 1 done"));
    // Only the request row still names her.
    t.q("DELETE FROM control_audit");
    t.hold();
    let sum = t.reerase().unwrap();
    assert_eq!(sum.erased, vec![r.clone()]);
    assert_eq!(t.result(&r)["status"], "finished");
    t.assert_policy(&r, DONE_SUBJECT);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_restored_tenant_loses_files_nobody_recorded() {
    let mut t = T::new();
    let f = t.file("stray");
    t.s3.files.borrow_mut().insert(f.clone(), Utc::now());
    let r = t.record(None, 30);
    t.hold();
    assert_eq!(t.reerase().unwrap().erased, vec![r.request_id]);
    assert!(!t.s3.has(&f));
}

impl T {
    /// Put an existing request into the erase log.
    fn log_request(&mut self, id: &str) {
        let row = self.q(&format!("SELECT scope, subject_hash, approved_at, execute_after FROM compliance_requests WHERE request_id = '{id}'"))[0].clone();
        let time = |k: &str| DateTime::parse_from_rfc3339(row[k].as_str().unwrap()).unwrap().with_timezone(&Utc);
        self.log.append(&Record { request_id: id.into(), tenant_id: self.id.clone(), scope: row["scope"].as_str().unwrap().into(),
            subject_hash: row["subject_hash"].as_str().unwrap().into(), approved_at: time("approved_at"), execute_after: time("execute_after") }).unwrap();
    }
    fn gate_report(&mut self) -> Value {
        self.c.query("SELECT report FROM job_runs WHERE job = 'compliance.reerase'", &[]).unwrap()[0]["report"].clone()
    }
    fn assert_cancelled(&mut self, id: &str) {
        let row = self.q(&format!("SELECT status, principal_id, cancelled_by, finished_at IS NOT NULL AS ended FROM compliance_requests WHERE request_id = '{id}'"))[0].clone();
        assert_eq!(row, json!({"status": "cancelled", "principal_id": null, "cancelled_by": "backup-restore", "ended": true}));
        let run = self.c.query("SELECT state FROM job_runs WHERE job = 'compliance.erase' AND ref ->> 'request_id' = $1", &[json!(id)]).unwrap();
        assert_eq!(run, vec![json!({"state": "cancelled"})]);
        assert_eq!(self.n(&format!("control_audit WHERE actor = 'backup-restore' AND action = 'erasure.cancel' \
            AND resource_type = 'compliance_requests' AND resource_id = '{id}'")), 1);
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn unlogged_approvals_are_cancelled_and_never_run() {
    for conflict in [false, true] {
        let mut t = T::new();
        t.chat("alice", "s-alice", ("Alice", "Corp"), "alice");
        t.chat("bob", "s-bob", ("Bob", "Corp"), "bob");
        let logged = t.record(Some("alice"), 30);
        let unlogged = t.request(Some(if conflict { "alice" } else { "bob" }), "approved");
        // A second tenant without any record, found only through its job run.
        let first = std::mem::replace(&mut t.id, tenant_id());
        let second = t.id.clone();
        t.chat("carol", "s-carol", ("Carol", "Corp"), "carol");
        let elsewhere = t.request(Some("carol"), "approved");
        // A third tenant found only through tenant_meta.
        t.id = tenant_id();
        let third = t.id.clone();
        t.q("INSERT INTO tenant_meta (id, display_name) VALUES ('{t}', 'third')");
        let catalogued = t.request(None, "running");
        t.q(&format!("DELETE FROM job_runs WHERE ref ->> 'request_id' = '{catalogued}'"));
        t.id = first.clone();
        t.hold();

        let sum = t.reerase().unwrap();
        assert_eq!(sum.erased, vec![logged.request_id.clone()]);
        let mut want = vec![unlogged.clone(), elsewhere.clone(), catalogued.clone()];
        want.sort();
        let mut got = sum.cancelled.clone();
        got.sort();
        assert_eq!(got, want);
        assert_eq!(t.gate_report()["cancelled"], json!(sum.cancelled));
        assert_eq!(t.result(&logged.request_id)["status"], "finished");
        assert_eq!(t.n(&format!("control_audit WHERE action = 'erasure.cancel' AND resource_id = '{}'", logged.request_id)), 0);
        t.assert_cancelled(&unlogged);
        t.id = second;
        t.assert_cancelled(&elsewhere);
        t.id = third;
        assert_eq!(t.result(&catalogued)["status"], "cancelled");
        t.q("DELETE FROM tenant_meta WHERE id = '{t}'");

        // Open again: the worker finds nothing to do.
        assert!(!reerase::pending(&mut t.c).unwrap());
        assert!(t.step().is_none());
        t.id = first;
        assert_eq!(t.n("memory_chat_messages WHERE principal_id = 'bob'"), 1);
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn logged_approvals_are_not_cancelled_and_cancellations_outlive_a_failure() {
    let mut t = T::new();
    t.chat("alice", "s-alice", ("Alice", "Corp"), "alice");
    t.chat("bob", "s-bob", ("Bob", "Corp"), "bob");
    let logged = t.request(Some("alice"), "approved");
    t.log_request(&logged);
    let unlogged = t.request(Some("bob"), "approved");
    t.hold();
    t.k8s.down.set(true);
    t.s3.down.set(true);
    assert!(t.reerase().is_err());
    assert_eq!(t.gate_report()["cancelled"], json!([unlogged]));
    assert_ne!(t.result(&logged)["status"], "cancelled");
    t.k8s.down.set(false);
    t.s3.down.set(false);
    let sum = t.reerase().unwrap();
    assert_eq!(sum.erased, vec![logged.clone()]);
    assert_eq!(sum.cancelled, vec![unlogged.clone()]);
    assert_eq!(t.gate_report()["cancelled"], json!([unlogged]));
    t.assert_cancelled(&unlogged);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn an_unlogged_erasure_in_progress_keeps_the_restore_closed() {
    for trace in ["pass = 1", "report = '{\"execution\": {\"deleted\": {\"files\": 1}}}'"] {
        let mut t = T::new();
        let waiting = t.request(Some("alice"), "approved");
        let started = t.request(Some("bob"), "running");
        t.q(&format!("UPDATE compliance_requests SET {trace} WHERE request_id = '{started}'"));
        t.hold();
        let err = t.reerase().unwrap_err();
        assert!(err.contains(&format!("reerase_unlogged_erasure:{started}")), "{err}");
        assert!(reerase::pending(&mut t.c).unwrap());
        assert_eq!(t.result(&started)["status"], "running");
        assert_eq!(t.result(&waiting)["status"], "approved");
    }
}

fn expire_old_checkpoints(t: &mut T) {
    t.q("UPDATE agent_checkpoints SET created_at = now() - interval '15 days'");
    let r = run_checkpoint_ttl(&mut t.c, Utc::now(), false).unwrap();
    assert!(r.failed.is_empty(), "{r:?}");
}

/// Builder/eval turns leave the participant only on the checkpoint. After 14 days the ledger keeps judgement.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn erase_after_checkpoint_expiry_matches_the_ledger() {
    let mut t = T::new();
    t.q("INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind)
         VALUES ('{t}', 'r-eval', 's-eval', 'alice', 0, 'final')");
    t.ev.add("aura.events.agent.invoke.done", 48,
        json!({"tenant_id": t.id, "payload": {"session_id": "s-eval", "run_id": run_id(48), "output": {"text": "x"}}}));
    expire_old_checkpoints(&mut t);
    assert_eq!(t.n("agent_checkpoints"), 0);
    assert_eq!(t.n("agent_checkpoint_participants"), 1);
    let (status, plan) = admin(&t, "POST", "/v1/erasures", json!({"scope": "user", "principal_id": "alice"}));
    assert_eq!(status, 201, "{plan}");
    let id = plan["erasure"]["request_id"].as_str().unwrap().to_string();
    let path = format!("/v1/erasures/{id}");
    assert_eq!(admin(&t, "POST", &format!("{path}/approve"), json!({"confirm": "alice"})).0, 202);
    t.q(&format!("UPDATE compliance_requests SET approved_at = approved_at - interval '25 hours',
                  execute_after = execute_after - interval '25 hours' WHERE request_id = '{id}';;
                  UPDATE job_runs SET not_before = now() WHERE job = 'compliance.erase'"));
    t.step();
    t.step();
    assert_eq!(t.n("agent_checkpoint_participants"), 0);
    assert_eq!(t.ev.left(), 0, "alice's done event is identified through the ledger");
    assert_eq!(t.result(&id)["verification"], "clean", "{}", t.result(&id));
}

/// Another participant only on an expired checkpoint still makes the conversation shared.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn shared_session_stays_shared_after_the_other_checkpoint_expires() {
    let mut t = T::new();
    t.chat("alice", "s-share", ("A", "B"), "alice");
    t.q("INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind)
         VALUES ('{t}', 'r-bob', 's-share', 'bob', 0, 'final')");
    expire_old_checkpoints(&mut t);
    assert_eq!(t.n("agent_checkpoint_participants WHERE principal_id = 'bob'"), 1);
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    let res = t.result(&r);
    assert_eq!(res["report"]["verification"]["not_erased"]["shared_sessions"], 1, "{res}");
    assert_eq!(t.n("agent_checkpoint_participants WHERE principal_id = 'bob'"), 1);
    assert_eq!(t.n("memory_chat_sessions"), 1, "shared conversation stays");
}

/// Ordinary chat still erases the same after checkpoints expire: chat tables remain.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn ordinary_chat_erase_is_unchanged_after_checkpoint_expiry() {
    let mut t = T::new();
    t.chat("alice", "s-alice", ("Alice", "Corp"), "alice");
    expire_old_checkpoints(&mut t);
    assert_eq!(t.n("agent_checkpoints"), 0);
    assert_eq!(t.n("agent_checkpoint_participants"), 0, "alice is already in memory_chat_*");
    let r = t.request(Some("alice"), "approved");
    t.step();
    t.step();
    assert_eq!(t.result(&r)["verification"], "clean", "{}", t.result(&r));
}
