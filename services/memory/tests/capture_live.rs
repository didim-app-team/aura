//! The deployed capture program against a real nats-server, a real Postgres and a fake LLM Gateway:
//! what is kept when something fails, and that nothing is kept twice.
//!
//! Ignored by default. Run through `deploy/scripts/smoke-memory-capture-retry.sh`, which creates a
//! throwaway database; it refuses any database not named `aura_verify*`.

use async_nats::jetstream::{self, consumer::pull, stream};
use aura_memory::handlers::handle_recall_request;
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use axum::{extract::State, http::StatusCode, routing::post, Json, Router};
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};

const TASK: &str = "aura.tasks.memory.capture";
const DURABLE: &str = "aura_memory_capture";

struct Killed(Child);
impl Drop for Killed {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// What the fake LLM Gateway does. It continues the first topic it is offered unless `new_topic`.
#[derive(Default)]
struct Llm {
    down: AtomicBool,
    new_topic: AtomicBool,
    delay_ms: AtomicU64,
    summaries: AtomicU64,
    triples: Mutex<Value>,
    /// The known facts it was shown last.
    known: Mutex<Vec<String>>,
}

async fn complete(State(llm): State<Arc<Llm>>, Json(req): Json<Value>) -> Result<Json<Value>, StatusCode> {
    let of = |i: usize| req["messages"][i]["content"].as_str().unwrap_or("").to_string();
    let summarize = of(0).contains("요약기");
    if summarize {
        llm.summaries.fetch_add(1, Ordering::SeqCst);
    }
    tokio::time::sleep(Duration::from_millis(llm.delay_ms.load(Ordering::SeqCst))).await;
    if llm.down.load(Ordering::SeqCst) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let reply = if summarize {
        let user = of(1);
        let (topics, turn) = user.split_once("\n\n이번 턴:\n").unwrap();
        let topics: Value = serde_json::from_str(topics.trim_start_matches("기존 주제:\n")).unwrap();
        let known = topics.get(0).filter(|_| !llm.new_topic.load(Ordering::SeqCst));
        let before = known.and_then(|t| t["summary"].as_str()).unwrap_or("");
        json!({"topic_id": known.map(|t| t["topic_id"].clone()), "title": "주제", "summary": format!("{before} {turn}")})
    } else {
        // Changed facts are named by their text here; the model names them by their number in the prompt.
        let known: Vec<Value> = of(1).lines().filter_map(|l| serde_json::from_str(l).ok()).filter(|k: &Value| k["no"].is_i64()).collect();
        let text = |k: &Value| format!("{} {} {}", k["subject"], k["predicate"], k["object"]).replace('"', "");
        let (changes, triples): (Vec<Value>, Vec<Value>) =
            llm.triples.lock().unwrap().as_array().unwrap().iter().cloned().partition(|t| t["replaces"].is_string());
        // The user's facts and the others are asked for one after the other; both get the same answer.
        if of(0).contains("\"triples\"") {
            json!({ "triples": triples })
        } else {
            *llm.known.lock().unwrap() = known.iter().map(text).collect();
            let user = of(1);
            let said = user.split_once("\n\n말:\n").unwrap().1;
            assert!(!user.contains("답: "), "only the user's words");
            let no = |t: &Value| known.iter().find(|k| t["replaces"] == text(k)).map_or(json!(99), |k| k["no"].clone());
            let change = |t: &Value| json!({"no": no(t), "object": t["object"], "object_type": "Thing", "quote": said});
            json!({ "changes": changes.iter().map(change).collect::<Vec<_>>() })
        }
    };
    Ok(Json(json!({"choices": [{"message": {"content": reply.to_string()}}]})))
}

/// Forwards to the database while `up`; otherwise hangs up, like a database that is restarting.
async fn proxy(up: Arc<AtomicBool>, to: u16) -> u16 {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut a, _)) = l.accept().await {
            if up.load(Ordering::SeqCst) {
                tokio::spawn(async move {
                    let mut b = TcpStream::connect(("127.0.0.1", to)).await.unwrap();
                    let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
                });
            }
        }
    });
    port
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

struct T {
    tenant: String,
    pg: SqlxClient,
    js: jetstream::Context,
    llm: Arc<Llm>,
    db_up: Arc<AtomicBool>,
    env: Vec<(&'static str, String)>,
    worker: Option<Killed>,
    _nats: Killed,
    dir: PathBuf,
}
impl Drop for T {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

impl T {
    /// Everything but the worker, so a test can prepare the queue first.
    async fn new() -> Self {
        let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
        assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
        let pg = SqlxClient::connect(&database_url(&dsn)).await.unwrap();

        let port = free_port();
        let dir = std::env::temp_dir().join(format!("aura-capture-{}-{port}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bin = std::env::var("NATS_SERVER_BIN").unwrap_or_else(|_| "nats-server".into());
        let nats = Killed(
            Command::new(bin)
                .args(["-a", "127.0.0.1", "-js", "-p", &port.to_string(), "-sd"])
                .arg(&dir)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("nats-server (NATS_SERVER_BIN)"),
        );
        let nats_url = format!("nats://127.0.0.1:{port}");
        let client = loop {
            match async_nats::connect(&nats_url).await {
                Ok(c) => break c,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        };
        let js = jetstream::new(client);
        for (name, subject, retention) in [
            ("AURA_TASKS", "aura.tasks.>", stream::RetentionPolicy::WorkQueue),
            ("AURA_EVENTS", "aura.events.>", stream::RetentionPolicy::Limits),
            ("AURA_DLQ", "aura.dlq.>", stream::RetentionPolicy::Limits),
        ] {
            let subjects = vec![subject.to_string()];
            js.create_stream(stream::Config { name: name.into(), subjects, retention, ..Default::default() }).await.unwrap();
        }

        let llm = Arc::new(Llm { triples: Mutex::new(json!([])), ..Default::default() });
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let llm_port = l.local_addr().unwrap().port();
        let app = Router::new().route("/v1/chat/completions", post(complete)).with_state(llm.clone());
        tokio::spawn(async move { axum::serve(l, app).await });

        let db_up = Arc::new(AtomicBool::new(true));
        let env = std::env::var("AURA_DATABASE_PORT").unwrap().parse().unwrap();
        let db_port = proxy(db_up.clone(), env).await;
        let env = vec![
            ("NATS_URL", nats_url),
            ("STREAM", "AURA_TASKS".into()),
            ("TASK_SUBJECT", TASK.into()),
            ("DURABLE", DURABLE.into()),
            ("RESP_TOPIC", "aura.events.memory.capture.done".into()),
            ("ERROR_TOPIC", "aura.events.memory.capture.error".into()),
            ("AURA_LLM_GATEWAY_URL", format!("http://127.0.0.1:{llm_port}")),
            ("AURA_DATABASE_PORT", db_port.to_string()),
            ("AURA_TASK_RETRY_S", "1,1,1".into()),
        ];
        let tenant = uuid::Uuid::now_v7().to_string();
        Self { tenant, pg, js, llm, db_up, env, worker: None, _nats: nats, dir }
    }

    async fn started() -> Self {
        let mut t = Self::new().await;
        t.start();
        t
    }
    fn start(&mut self) {
        let bin = env!("CARGO_BIN_EXE_aura-memory-capture");
        self.worker = Some(Killed(Command::new(bin).envs(self.env.iter().cloned()).spawn().unwrap()));
    }

    fn turn(&self, session: &str, who: &str, turn: &str, text: &str) -> Value {
        json!({"id": format!("capture:{turn}"), "type": "memory.capture", "tenant_id": self.tenant, "payload": {
            "session_id": session, "principal_id": who, "turn_id": format!("turn:{turn}"), "agent_name": "a",
            "agent_version": "1.0.0", "recent_turns": [
                {"role": "user", "content": text}, {"role": "assistant", "content": format!("답: {text}")}]}})
    }
    async fn publish(&self, v: &Value) {
        self.js.publish(TASK, v.to_string().into()).await.unwrap().await.unwrap();
    }
    async fn count(&self, stream: &str) -> u64 {
        self.js.get_stream(stream).await.unwrap().info().await.unwrap().state.messages
    }
    /// Until the queue is empty: every message was finished one way or the other.
    async fn drained(&self) {
        let start = Instant::now();
        while self.count("AURA_TASKS").await > 0 {
            assert!(start.elapsed() < Duration::from_secs(40), "the queue does not drain");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        // Events are published before the message is settled, but leave a second delivery time to show.
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    async fn send(&self, v: &Value) {
        self.publish(v).await;
        self.drained().await;
    }
    async fn all(&self, stream: &str) -> Vec<(String, Value)> {
        let n = self.count(stream).await as usize;
        let c = self.js.get_stream(stream).await.unwrap().create_consumer(pull::Config::default()).await.unwrap();
        let mut out = vec![];
        let mut batch = c.fetch().max_messages(n + 1).expires(Duration::from_millis(500)).messages().await.unwrap();
        while let Some(Ok(m)) = batch.next().await {
            out.push((m.subject.to_string(), serde_json::from_slice(&m.payload).unwrap()));
        }
        out
    }
    fn q(&mut self, sql: &str) -> Vec<Value> {
        let tenant = self.tenant.clone();
        with_tenant_tx(&mut self.pg, &tenant, |c| c.query(sql, &[])).unwrap_or_else(|e| panic!("{sql}: {e}"))
    }
    fn n(&mut self, what: &str) -> i64 {
        self.q(&format!("SELECT count(*) AS n FROM {what}"))[0]["n"].as_i64().unwrap()
    }
    /// One turn, saved once.
    fn assert_once(&mut self) {
        assert_eq!(self.n("memory_chat_messages"), 2, "chat history");
        assert_eq!(self.n("memory_topic_summaries"), 1, "topics");
        assert_eq!(self.n("memory_items WHERE memory_type = 'short_term'"), 1, "snapshots");
        assert_eq!(self.n("memory_items WHERE memory_type = 'episodic'"), 1, "summaries");
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_turn_survives_a_database_outage_and_is_saved_once() {
    let mut t = T::started().await;
    t.db_up.store(false, Ordering::SeqCst);
    let turn = t.turn("s1", "kim", "r1", "제주도에 가고 싶어");
    t.publish(&turn).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(t.count("AURA_TASKS").await, 1, "given up while the database is down");
    t.db_up.store(true, Ordering::SeqCst);
    t.drained().await;
    t.assert_once();
    assert_eq!(t.count("AURA_DLQ").await, 0);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn after_the_last_try_the_turn_waits_in_the_dlq_and_can_be_replayed() {
    let mut t = T::started().await;
    t.db_up.store(false, Ordering::SeqCst);
    let turn = t.turn("s1", "kim", "r1", "제주도에 가고 싶어");
    t.send(&turn).await;
    let dlq = t.all("AURA_DLQ").await;
    assert_eq!(dlq.len(), 1, "{dlq:?}");
    let (subject, letter) = &dlq[0];
    assert_eq!(subject, "aura.dlq.tasks.memory.capture");
    assert_eq!((&letter["src"], &letter["id"], &letter["path"]), (&json!(TASK), &turn["id"], &json!("term")), "{letter}");
    assert_eq!((&letter["tries"], &letter["may_have_run"], &letter["payload"]), (&json!(4), &json!(false), &turn), "{letter}");
    let errors = t.all("AURA_EVENTS").await;
    assert_eq!(errors.len(), 1, "one error, not one per try: {errors:?}");
    assert_eq!((&errors[0].1["id"], &errors[0].1["tenant_id"]), (&turn["id"], &turn["tenant_id"]));

    t.db_up.store(true, Ordering::SeqCst);
    let again = letter["payload"].clone();
    t.send(&again).await;
    t.send(&again).await;
    t.assert_once();
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_malformed_message_ends_at_once() {
    let t = T::started().await;
    let started = Instant::now();
    for bad in [json!("no object"), json!({"payload": {"text": "x"}}), json!({"tenant_id": "no-uuid", "payload": {"text": "x"}}),
                json!({"tenant_id": t.tenant, "payload": {}})] {
        t.publish(&bad).await;
    }
    t.js.publish(TASK, "{broken".into()).await.unwrap().await.unwrap();
    t.drained().await;
    assert!(started.elapsed() < Duration::from_secs(3), "retried: {:?}", started.elapsed());
    let events = t.all("AURA_EVENTS").await;
    assert_eq!(events.len(), 5, "{events:?}");
    assert!(events.iter().all(|(s, _)| s == "aura.events.memory.capture.error"), "{events:?}");
    assert_eq!(t.count("AURA_DLQ").await, 0, "nobody can repair these");
}

/// The acknowledgement of a saved turn can get lost, and by then the topic has moved on.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn an_old_turn_delivered_again_changes_nothing() {
    let mut t = T::started().await;
    let (first, second) = (t.turn("s1", "kim", "r1", "하나"), t.turn("s1", "kim", "r2", "둘"));
    t.send(&first).await;
    t.send(&second).await;
    let state = "(SELECT * FROM memory_topic_summaries) x";
    let before = t.q(&format!("SELECT * FROM {state}"));
    let items = t.n("memory_items");
    let llm = t.llm.summaries.load(Ordering::SeqCst);
    t.send(&first).await;
    assert_eq!(t.q(&format!("SELECT * FROM {state}")), before);
    assert_eq!((t.n("memory_items"), t.n("memory_chat_messages")), (items, 4));
    assert_eq!(t.llm.summaries.load(Ordering::SeqCst), llm, "no LLM call for a saved turn");
}

/// Messages must not wait here with their clock running, nor lose it while they are worked on.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn work_longer_than_ack_wait_is_done_once() {
    let mut t = T::new().await;
    let config = pull::Config {
        durable_name: Some(DURABLE.into()),
        filter_subject: TASK.into(),
        ack_wait: Duration::from_secs(2),
        max_deliver: 5,
        max_ack_pending: 32,
        ..Default::default()
    };
    t.js.get_stream("AURA_TASKS").await.unwrap().create_consumer(config).await.unwrap();
    t.llm.delay_ms.store(1500, Ordering::SeqCst); // twice per turn
    for i in 0..3 {
        let turn = t.turn("s1", "kim", &format!("r{i}"), "천천히");
        t.publish(&turn).await;
    }
    t.start();
    t.drained().await;
    assert_eq!(t.llm.summaries.load(Ordering::SeqCst), 3, "each turn summarized once");
    assert_eq!(t.q("SELECT turn_count AS n FROM memory_topic_summaries"), [json!({"n": 3})]);
    assert_eq!((t.n("memory_items WHERE memory_type = 'short_term'"), t.n("memory_chat_messages")), (3, 6));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn an_llm_outage_is_waited_for_and_then_worked_around() {
    let mut t = T::started().await;
    t.llm.down.store(true, Ordering::SeqCst);
    let turn = t.turn("s1", "kim", "r1", "제주도에 가고 싶어");
    t.send(&turn).await;
    assert_eq!(t.llm.summaries.load(Ordering::SeqCst), 2, "tried again once");
    t.assert_once();
    let done = t.all("AURA_EVENTS").await;
    assert_eq!(done.last().unwrap().1["payload"]["summarizer"], "fallback", "{done:?}");
    assert!(t.facts(false).is_empty(), "nobody has read the turn: no facts by rule from it");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_fact_about_itself_is_skipped_alone() {
    let mut t = T::started().await;
    let is = |s: &str, o: &str| json!({"subject": s, "subject_type": "E", "predicate": "is", "object": o, "object_type": "E"});
    *t.llm.triples.lock().unwrap() = json!([is("제주", "섬"), is("제주", "제주"), is("한라산", "산")]);
    let turn = t.turn("s1", "kim", "r1", "제주도");
    t.send(&turn).await;
    t.assert_once();
    let facts = t.q("SELECT content FROM memory_items WHERE memory_type = 'semantic' ORDER BY content COLLATE \"C\" DESC");
    assert_eq!(facts, [json!({"content": "한라산 is 산"}), json!({"content": "제주 is 섬"})]);
    assert_eq!((t.n("memory_edges"), t.n("memory_nodes")), (2, 4));
    // Each subject points at its own fact.
    let linked = t.n("memory_nodes n JOIN memory_items i ON i.id = n.item_id AND i.content LIKE n.name || ' is %'");
    assert_eq!(linked, 2);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_conversation_belongs_to_the_user_who_started_it() {
    let mut t = T::started().await;
    t.send(&t.turn("s1", "kim", "r1", "제주도 여행")).await;
    let mut nobody = t.turn("s1", "x", "r3", "이름 없음");
    nobody["payload"].as_object_mut().unwrap().remove("principal_id");
    t.send(&t.turn("s1", "lee", "r2", "다른 사람")).await;
    t.send(&nobody).await;
    t.assert_once();
    assert_eq!(t.q("SELECT principal_id FROM memory_chat_sessions"), [json!({"principal_id": "kim"})]);
    assert_eq!(t.count("AURA_DLQ").await, 0);

    let recall = |who: Option<&str>| {
        let ask = json!({"tenant_id": t.tenant, "session_id": "s1", "principal_id": who, "query": "제주도 여행지"});
        let (status, body) = tokio::task::block_in_place(|| handle_recall_request(ask.to_string().as_bytes())).unwrap();
        assert_eq!(status, 200, "{body}");
        serde_json::from_str::<Value>(&body).unwrap()["payload"]["items"].as_array().unwrap().len()
    };
    assert!(recall(Some("kim")) > 0);
    assert_eq!((recall(Some("lee")), recall(None)), (0, 0));
}

/// Its text must not come back, not even in the DLQ.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_turn_of_an_erased_conversation_is_dropped() {
    let mut t = T::started().await;
    let tenant = t.tenant.clone();
    t.q(&format!("INSERT INTO memory_erased_sessions (tenant_id, session_id, request_id, cutoff) \
        VALUES ('{tenant}', 's1', gen_random_uuid(), now() + interval '1 hour') RETURNING 1 AS x"));
    let run = uuid::Uuid::now_v7().to_string();
    t.send(&t.turn("s1", "kim", &run, "지운 이야기")).await;
    assert_eq!((t.n("memory_items"), t.n("memory_chat_messages"), t.count("AURA_DLQ").await), (0, 0, 0));
    let events = t.all("AURA_EVENTS").await;
    assert_eq!((events.len(), &events[0].1["error"]), (1, &json!("session_erased")));
}

/// Killed in the middle of a turn, with a second worker already running (as in a rollout).
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn workers_that_die_or_overlap_lose_and_repeat_nothing() {
    let mut t = T::new().await;
    let config = pull::Config {
        durable_name: Some(DURABLE.into()),
        filter_subject: TASK.into(),
        ack_wait: Duration::from_secs(2),
        max_deliver: 5,
        ..Default::default()
    };
    t.js.get_stream("AURA_TASKS").await.unwrap().create_consumer(config).await.unwrap();
    t.llm.delay_ms.store(300, Ordering::SeqCst);
    for i in 0..5 {
        t.publish(&t.turn("s1", "kim", &format!("r{i}"), &format!("말{i}"))).await;
    }
    t.start();
    let dying = t.worker.take().unwrap();
    while t.llm.summaries.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    t.start();
    let _second = t.worker.take();
    t.start();
    drop(dying);
    t.drained().await;
    // Two turns that start at the same moment may each open a topic; that is not a loss.
    let said = t.q("SELECT sum(turn_count)::bigint AS n, string_agg(summary_text, ' ') AS s, count(*) AS topics FROM memory_topic_summaries");
    assert_eq!(said[0]["n"], 5, "{said:?}");
    for i in 0..5 {
        assert_eq!(said[0]["s"].as_str().unwrap().matches(&format!("답: 말{i}")).count(), 1, "{said:?}");
    }
    assert_eq!(t.n("memory_chat_messages"), 10);
    assert_eq!(json!(t.n("memory_items WHERE memory_type = 'episodic'")), said[0]["topics"]);
}

/// Runs without a session are no conversation with each other.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn turns_without_a_session_stay_apart() {
    let mut t = T::started().await;
    for (who, run) in [("kim", "r1"), ("lee", "r2")] {
        let mut turn = t.turn("", who, run, "세션 없음");
        turn["payload"]["session_id"] = Value::Null;
        t.send(&turn).await;
    }
    let owners = t.q("SELECT session_id, principal_id FROM memory_chat_sessions ORDER BY 1");
    assert_eq!(owners, [json!({"session_id": "turn:r1", "principal_id": "kim"}), json!({"session_id": "turn:r2", "principal_id": "lee"})]);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_topic_that_goes_on_keeps_one_summary() {
    let mut t = T::started().await;
    for i in 1..=3 {
        t.send(&t.turn("s1", "kim", &format!("r{i}"), &format!("이야기{i}"))).await;
        if i == 1 {
            // Last touched in an earlier month: the row lives in another partition.
            t.q("UPDATE memory_items SET created_at = created_at - interval '1 month' WHERE memory_type = 'episodic'");
        }
    }
    let rows = t.q("SELECT i.id = s.episodic_item_id AS linked, i.content = s.summary_text AS same, \
        i.metadata->>'turn_id' AS turn, i.created_at > now() - interval '1 hour' AS fresh, s.turn_count, \
        i.content LIKE '%이야기1%이야기2%이야기3%' AS whole FROM memory_items i, memory_topic_summaries s WHERE i.memory_type = 'episodic'");
    assert_eq!(rows, [json!({"linked": true, "same": true, "turn": "turn:r3", "fresh": true, "turn_count": 3, "whole": true})]);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn two_topics_may_get_the_same_title() {
    let mut t = T::started().await;
    t.llm.new_topic.store(true, Ordering::SeqCst);
    for i in 1..=3 {
        t.send(&t.turn("s1", "kim", &format!("r{i}"), "안녕")).await;
    }
    let titles = t.q("SELECT topic_title AS t FROM memory_topic_summaries ORDER BY created_at");
    assert_eq!(titles, [json!({"t": "주제"}), json!({"t": "주제 (2)"}), json!({"t": "주제 (3)"})]);
}

/// A turn that had to wait is saved after the next one, but was asked before it.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn history_is_in_the_order_the_user_asked() {
    let mut t = T::started().await;
    let first = uuid::Uuid::now_v7().to_string();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let second = uuid::Uuid::now_v7().to_string();
    t.send(&t.turn("s1", "kim", &second, "둘")).await;
    t.send(&t.turn("s1", "kim", &first, "하나")).await;
    let said = t.q("SELECT content AS c FROM memory_chat_messages ORDER BY created_at, idx");
    assert_eq!(said, ["하나", "답: 하나", "둘", "답: 둘"].map(|c| json!({ "c": c })));
}

fn fact(s: &str, p: &str, o: &str) -> Value {
    json!({"subject": s, "subject_type": "Person", "predicate": p, "object": o, "object_type": "Thing"})
}
/// The object of the known fact `old` is now this one.
fn now(old: &str, object: &str) -> Value {
    json!({"replaces": old, "object": object})
}

impl T {
    /// A turn from which the model takes these facts.
    async fn learn(&self, session: &str, who: &str, text: &str, facts: Value) {
        *self.llm.triples.lock().unwrap() = facts;
        self.send(&self.turn(session, who, &uuid::Uuid::now_v7().to_string(), text)).await;
    }
    fn facts(&mut self, closed: bool) -> Vec<String> {
        let rows = self.q(&format!("SELECT COALESCE(principal_id, '-') || ': ' || content AS f FROM memory_items \
            WHERE memory_type = 'semantic' AND (valid_until IS NOT NULL) = {closed} ORDER BY created_at, content"));
        rows.iter().map(|r| r["f"].as_str().unwrap().to_string()).collect()
    }
    fn edges(&mut self, closed: bool) -> i64 {
        self.n(&format!("memory_edges WHERE (valid_until IS NOT NULL) = {closed}"))
    }
}

/// The summary of a topic is read again with every turn, so the same facts come back all the time.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn the_same_fact_is_kept_once_per_user() {
    let mut t = T::started().await;
    t.learn("s1", "kim", "나는 커피 좋아해", json!([fact("사용자", "좋아함", "Coffee")])).await;
    let first = t.q("SELECT id, updated_at FROM memory_items WHERE memory_type = 'semantic'");
    t.learn("s1", "kim", "응", json!([fact("사용자", "좋아함", "Coffee")])).await;
    // Another conversation, other spacing, other letters, another type, twice in one answer.
    let mut again = fact(" 사용자", "좋아함", "coffee ");
    again["object_type"] = json!("Drink");
    t.learn("s2", "kim", "커피", json!([again, again])).await;
    assert_eq!(t.facts(false), ["kim: 사용자 좋아함 Coffee"]);
    assert_eq!(t.q("SELECT id, updated_at FROM memory_items WHERE memory_type = 'semantic'"), first, "no new embedding");
    assert_eq!((t.edges(false), t.n("memory_nodes")), (1, 2));

    t.learn("s3", "lee", "나도", json!([fact("사용자", "좋아함", "Coffee")])).await;
    assert_eq!(t.facts(false), ["kim: 사용자 좋아함 Coffee", "lee: 사용자 좋아함 Coffee"], "not the same user");
    assert_eq!(t.edges(false), 2);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn two_conversations_at_once_keep_the_fact_once() {
    let mut t = T::new().await;
    *t.llm.triples.lock().unwrap() = json!([fact("사용자", "좋아함", "커피"), fact("사용자", "거주지", "서울")]);
    for i in 0..6 {
        t.publish(&t.turn(&format!("s{i}"), "kim", &format!("r{i}"), "커피")).await;
    }
    t.start();
    let _second = t.worker.take();
    t.start();
    t.drained().await;
    assert_eq!(t.n("memory_chat_messages"), 12);
    assert_eq!((t.facts(false).len(), t.edges(false)), (2, 2));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_changed_fact_closes_the_old_one() {
    let mut t = T::started().await;
    let (seoul, busan) = (fact("사용자", "거주지", "서울"), fact("사용자", "거주지", "부산"));
    t.learn("s1", "kim", "나는 서울 살아", json!([seoul])).await;
    t.learn("s9", "lee", "나는 서울 살아", json!([seoul])).await;
    // In another conversation; the same reply may still name the old one.
    t.learn("s2", "kim", "부산으로 이사했어", json!([seoul, now("사용자 거주지 서울", "부산")])).await;
    assert_eq!(t.facts(true), ["kim: 사용자 거주지 서울"]);
    assert_eq!(t.facts(false), ["lee: 사용자 거주지 서울", "kim: 사용자 거주지 부산"]);
    let link = t.n("memory_items n JOIN memory_items o ON o.id = n.supersedes_id AND o.valid_until IS NOT NULL WHERE n.content LIKE '%부산'");
    assert_eq!((link, t.edges(true), t.edges(false)), (1, 1, 2));

    // The summary still tells where the user came from.
    t.learn("s2", "kim", "날씨 어때", json!([seoul, busan])).await;
    assert_eq!((t.facts(true).len(), t.facts(false).len()), (1, 2), "the old fact came back");
    // Really back again.
    t.learn("s2", "kim", "다시 서울로 왔어", json!([now("사용자 거주지 부산", "서울")])).await;
    assert_eq!(t.facts(false), ["lee: 사용자 거주지 서울", "kim: 사용자 거주지 서울"]);
    assert_eq!((t.facts(true).len(), t.edges(true), t.edges(false)), (2, 2, 2));
}

/// The model alone does not decide: whatever is not certain stays.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn an_uncertain_change_closes_nothing() {
    let mut t = T::started().await;
    t.learn("s1", "kim", "사과 좋아하고 서울 살아", json!([fact("사용자", "좋아함", "사과"), fact("사용자", "거주지", "서울")])).await;
    // Both are true, and the model does not say otherwise.
    t.learn("s1", "kim", "배도 좋아해", json!([fact("사용자", "좋아함", "배")])).await;
    // Another relation, another subject.
    t.learn("s1", "kim", "부산에서 일해", json!([fact("사용자", "근무지", "부산")])).await;
    t.learn("s1", "kim", "동생은 대구 살아", json!([fact("동생", "거주지", "대구")])).await;
    assert_eq!(t.facts(false).len(), 5);
    // The user did not say it: only the answer or the summary did. Then it is no fact either.
    t.learn("s1", "kim", "이사했어", json!([now("사용자 거주지 서울", "제주")])).await;
    // It is only mentioned.
    t.learn("s1", "kim", "고마워. 제주 날씨 알려줘", json!([now("사용자 거주지 서울", "제주")])).await;
    // A fact it was not shown.
    t.learn("s1", "kim", "부산 살아", json!([now("사용자 거주지 대전", "부산")])).await;
    assert_eq!((t.facts(true), t.edges(true)), (vec![], 0));
    assert_eq!(t.facts(false).len(), 5);
}

/// A turn that had to wait knows less than what is stored.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_late_turn_closes_nothing_newer() {
    let mut t = T::started().await;
    let late = uuid::Uuid::now_v7().to_string();
    tokio::time::sleep(Duration::from_millis(20)).await;
    t.learn("s1", "kim", "부산으로 이사했어", json!([fact("사용자", "거주지", "부산")])).await;
    *t.llm.triples.lock().unwrap() = json!([now("사용자 거주지 부산", "서울")]);
    t.send(&t.turn("s1", "kim", &late, "서울 살아")).await;
    assert!(t.facts(false).contains(&"kim: 사용자 거주지 부산".to_string()));
    assert_eq!(t.facts(true), Vec::<String>::new());
}

/// What was said before an approved erasure is going to be erased, what is said after it is kept.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_waiting_erasure_keeps_the_new_fact_apart() {
    let mut t = T::started().await;
    t.learn("s1", "kim", "커피 좋아해", json!([fact("사용자", "좋아함", "커피")])).await;
    let tenant = t.tenant.clone();
    t.q(&format!("INSERT INTO compliance_requests (tenant_id, scope, principal_id, subject_hash, status, requested_by, approved_at, execute_after) \
        VALUES ('{tenant}', 'user', 'kim', 'x', 'approved', 'ops', now(), now() + interval '24 hours') RETURNING 1 AS x"));
    tokio::time::sleep(Duration::from_millis(20)).await;
    t.learn("s1", "kim", "커피 좋아해", json!([fact("사용자", "좋아함", "커피")])).await;
    assert_eq!((t.facts(false).len(), t.edges(false)), (2, 2));
}

/// Rows of older versions have no `fact` in their metadata and may exist several times.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn facts_of_older_versions_are_recognized() {
    let mut t = T::started().await;
    t.learn("s1", "kim", "서울 살아", json!([fact("사용자", "거주지", "서울")])).await;
    t.q("INSERT INTO memory_items (tenant_id, memory_type, principal_id, session_id, content, metadata) \
         SELECT tenant_id, memory_type, principal_id, session_id, content, metadata FROM memory_items WHERE memory_type = 'semantic' RETURNING id");
    t.q("UPDATE memory_items SET metadata = metadata - 'fact', created_at = created_at - interval '1 day' WHERE memory_type = 'semantic' RETURNING id");
    t.learn("s1", "kim", "응", json!([fact("사용자", "거주지", "서울")])).await;
    assert_eq!((t.facts(false).len(), t.edges(false)), (2, 1), "nothing added, nothing cleaned up");
    t.learn("s1", "kim", "부산으로 이사했어", json!([now("사용자 거주지 서울", "부산")])).await;
    assert_eq!(t.facts(false), ["kim: 사용자 거주지 부산"], "all copies are closed");
}

/// What gemma-4-12b-it may answer: known facts again, cut at another place.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn known_facts_cut_differently_are_not_stored_again() {
    let mut t = T::started().await;
    let cut = |s: &str, o: &str| fact(s, "은", o);
    t.learn("s1", "kim", "나는 서울에 살고 개발자로 일해", json!([fact("사용자", "거주지", "서울"), fact("사용자", "직업", "개발자")])).await;
    t.learn("s1", "kim", "나 부산으로 이사했어. 이제 부산에 살아",
        json!([now("사용자 거주지 서울", "부산"), cut("사용자 거주지", "부산"), cut("사용자 직업", "개발자")])).await;
    t.learn("s2", "kim", "고마워", json!([cut("사용자 거주지", "서울"), cut("사용자 직업", "개발자"), cut("서울 현재 기온", "-0.1℃")])).await;
    assert_eq!(t.facts(false), ["kim: 사용자 직업 개발자", "kim: 사용자 거주지 부산"]);
    assert_eq!(t.facts(true), ["kim: 사용자 거주지 서울"]);
    assert_eq!((t.edges(false), t.edges(true)), (2, 1));
    assert_eq!(t.n("memory_nodes WHERE name = '사용자'"), 1, "the change continues at the same node");

    // Rows stored that way before are not shown to the model.
    t.q("UPDATE memory_items SET metadata = jsonb_set(metadata, '{fact,predicate}', '\"은\"') WHERE content = '사용자 직업 개발자' RETURNING id");
    t.learn("s2", "kim", "응", json!([])).await;
    assert_eq!(*t.llm.known.lock().unwrap(), ["사용자 거주지 부산"]);
}

/// A rollout: the old process finishes what it has and leaves the rest to the new one.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a throwaway Postgres and nats-server"]
async fn a_worker_told_to_stop_takes_nothing_new() {
    async fn stop(t: &mut T, during: impl std::future::Future<Output = ()>) -> Duration {
        let mut old = t.worker.take().unwrap();
        assert!(Command::new("kill").arg("-TERM").arg(old.0.id().to_string()).status().unwrap().success());
        let told = Instant::now();
        during.await;
        loop {
            if let Some(end) = old.0.try_wait().unwrap() {
                assert!(end.success(), "{end}");
                return told.elapsed();
            }
            assert!(told.elapsed() < Duration::from_secs(20), "still running");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    // Busy: the first turn is finished, the second one waits.
    let mut t = T::started().await;
    t.llm.delay_ms.store(1500, Ordering::SeqCst);
    let (first, second) = (t.turn("s1", "kim", "r1", "하나"), t.turn("s1", "kim", "r2", "둘"));
    t.publish(&first).await;
    t.publish(&second).await;
    while t.llm.summaries.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    stop(&mut t, async {}).await;
    let saved = |t: &mut T| t.q("SELECT DISTINCT turn_id AS t FROM memory_chat_messages ORDER BY 1").iter().map(|r| r["t"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(saved(&mut t), ["turn:r1"]);
    t.llm.delay_ms.store(0, Ordering::SeqCst);
    t.start();
    t.drained().await;
    assert_eq!(saved(&mut t), ["turn:r1", "turn:r2"]);

    // Idle: what comes after the signal is not for it either, and does not wait for ack_wait.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let (js, third) = (t.js.clone(), t.turn("s1", "kim", "r3", "셋").to_string());
    let took = stop(&mut t, async move {
        tokio::time::sleep(Duration::from_millis(300)).await;
        js.publish(TASK, third.into()).await.unwrap().await.unwrap();
    }).await;
    assert!(took < Duration::from_secs(8), "{took:?}");
    assert_eq!(saved(&mut t).len(), 2);
    t.start();
    let start = Instant::now();
    t.drained().await;
    assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
    assert_eq!(saved(&mut t).len(), 3);
}
