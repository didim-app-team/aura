//! TTL and object GC against a real Postgres: what the in-memory fakes cannot show (locks, triggers,
//! RLS, privileges, the SQL itself). S3 is a fake here on purpose, to stop GC at exact moments.
//!
//! Ignored by default. Run through `deploy/scripts/smoke-memory-lifecycle.sh`, which creates a
//! throwaway database; it refuses any database not named `aura_verify*`.

use aura_memory::checkpoint_ttl::{run_checkpoint_ttl, CHECKPOINT_HOT_DAYS, LEDGER_HOT_DAYS};
use aura_memory::object_gc::{run_object_gc, ObjectStore, Report, GRACE_DAYS};
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient, StoreError};
use aura_memory::ttl::run_ttl;
use aura_s3::{Object, Page, S3Error};
use chrono::{DateTime, Duration, Utc};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::Mutex;
use std::thread;

fn pg() -> SqlxClient {
    let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}
fn exec(c: &mut SqlxClient, sql: &str) -> Vec<Value> {
    c.query(sql, &[]).unwrap_or_else(|e| panic!("{sql}: {e}"))
}
fn count(c: &mut SqlxClient, tenant: &str, sql: &str) -> i64 {
    with_tenant_tx(c, tenant, |c| c.query(sql, &[])).unwrap()[0]["n"].as_i64().unwrap()
}
fn sleep_ms(ms: u64) {
    thread::sleep(std::time::Duration::from_millis(ms));
}

struct Store<'a> {
    objects: Mutex<BTreeMap<String, DateTime<Utc>>>,
    before_delete: Box<dyn Fn(&str) + Sync + 'a>,
}
impl<'a> Store<'a> {
    fn new(keys: &[String]) -> Self {
        let old = Utc::now() - Duration::days(GRACE_DAYS + 1);
        Self {
            objects: Mutex::new(keys.iter().map(|k| (k.clone(), old)).collect()),
            before_delete: Box::new(|_| {}),
        }
    }
    fn keys(&self) -> Vec<String> {
        self.objects.lock().unwrap().keys().cloned().collect()
    }
}
impl ObjectStore for Store<'_> {
    fn list(&self, prefix: &str, delim: Option<&str>, _: Option<&str>) -> Result<Page, S3Error> {
        let objects = self.objects.lock().unwrap();
        if delim.is_some() {
            let mut prefixes: Vec<_> = objects.keys().map(|k| format!("{}/", &k[..44])).collect();
            prefixes.dedup();
            return Ok(Page { prefixes, ..Page::default() });
        }
        let objects = objects
            .iter()
            .filter(|(k, _)| k.starts_with(prefix))
            .map(|(k, t)| Object { key: k.clone(), last_modified: *t, etag: "e".into() })
            .collect();
        Ok(Page { objects, ..Page::default() })
    }
    fn head(&self, key: &str) -> Result<Option<Object>, S3Error> {
        let objects = self.objects.lock().unwrap();
        Ok(objects.get(key).map(|t| Object { key: key.into(), last_modified: *t, etag: "e".into() }))
    }
    fn delete_if_match(&self, key: &str, _: &str) -> Result<(), S3Error> {
        (self.before_delete)(key);
        self.objects.lock().unwrap().remove(key);
        Ok(())
    }
}

/// A fresh tenant per test, so tests do not see each other.
fn tenant() -> String {
    uuid::Uuid::now_v7().to_string()
}
fn key(t: &str, name: &str) -> String {
    format!("tenants/{t}/refs/{name}")
}
fn gc(s: &Store) -> Report {
    run_object_gc(&mut pg(), s, Utc::now(), false).unwrap()
}
const ADD_REF: &str = "INSERT INTO memory_items (tenant_id, memory_type, content, metadata) \
VALUES ($1::uuid, 'semantic', 'x', jsonb_build_object('content_ref', jsonb_build_object('key', $2::text)))";
fn add_ref(c: &mut SqlxClient, t: &str, k: &str) -> Result<(), StoreError> {
    with_tenant_tx(c, t, |c| c.query(ADD_REF, &[json!(t), json!(k)])).map(|_| ())
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn gc_keeps_every_kind_of_reference_and_repeats_cleanly() {
    let (t, mut c) = (tenant(), pg());
    let keys: Vec<String> =
        ["audit", "ckpt", "item", "orphan", "registry"].iter().map(|n| key(&t, n)).collect();
    add_ref(&mut c, &t, &keys[2]).unwrap();
    for (sql, k) in [
        ("INSERT INTO memory_audit (tenant_id, action, detail) VALUES ($1::uuid, 'x', \
          jsonb_build_object('content_ref', jsonb_build_object('key', $2::text)))", &keys[0]),
        ("INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind, content_ref) \
          VALUES ($1::uuid, 'r', 's', 'p', 0, 'turn', 's3://aura-content/' || $2::text)", &keys[1]),
        ("INSERT INTO memory_content_refs (tenant_id, object_key, ref_kind, ref_id) \
          VALUES ($1::uuid, $2, 'archive', 'a')", &keys[4]),
    ] {
        with_tenant_tx(&mut c, &t, |c| c.query(sql, &[json!(t), json!(k)])).unwrap();
    }
    let s = Store::new(&keys);
    let r = gc(&s);
    assert!(!r.failed(), "{:?}", r.tenants);
    assert_eq!((r.tenants[0].live, r.tenants[0].deleted.clone()), (4, vec![keys[3].clone()]));
    let r = gc(&s);
    assert!(!r.failed() && r.tenants[0].deleted.is_empty() && s.keys().len() == 4);
    let done = "SELECT count(*) AS n FROM memory_object_deletions WHERE state = 'deleted' AND deleted_at IS NOT NULL";
    assert_eq!(count(&mut c, &t, done), 1);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn uncommitted_reference_makes_gc_wait_and_keep() {
    let (t, mut c) = (tenant(), pg());
    let k = key(&t, "a");
    let s = Store::new(std::slice::from_ref(&k));
    // GC's first look cannot see this row yet; only the lock makes it wait for the commit.
    exec(&mut c, "BEGIN");
    exec(&mut c, &format!("SELECT set_config('app.tenant_id', '{t}', true)"));
    c.query(ADD_REF, &[json!(t), json!(k)]).unwrap();
    thread::scope(|scope| {
        let run = scope.spawn(|| gc(&s));
        sleep_ms(1500);
        assert!(!run.is_finished(), "GC must be waiting for the key lock");
        exec(&mut c, "COMMIT");
        let r = run.join().unwrap();
        assert!(!r.failed() && r.tenants[0].deleted.is_empty(), "{:?}", r.tenants);
    });
    assert_eq!(s.keys(), vec![k]);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn reference_during_the_s3_delete_is_refused() {
    let t = tenant();
    let k = key(&t, "a");
    let seen = Mutex::new(None);
    let mut s = Store::new(std::slice::from_ref(&k));
    s.before_delete = Box::new(|key| {
        *seen.lock().unwrap() = Some(add_ref(&mut pg(), &t, key).unwrap_err().to_string());
    });
    assert_eq!(gc(&s).tenants[0].deleted, vec![k.clone()]);
    let e = seen.lock().unwrap().clone().unwrap();
    assert!(e.contains("content_ref_object_deleted"), "{e}");
    // Still refused afterwards: the object no longer exists.
    assert!(add_ref(&mut pg(), &t, &k).is_err());
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn stuck_writer_times_out_and_keeps_the_object() {
    let (t, mut c) = (tenant(), pg());
    let k = key(&t, "a");
    let s = Store::new(std::slice::from_ref(&k));
    exec(&mut c, "BEGIN");
    exec(&mut c, &format!("SELECT set_config('app.tenant_id', '{t}', true)"));
    c.query(ADD_REF, &[json!(t), json!(k)]).unwrap();
    let r = gc(&s);
    exec(&mut c, "ROLLBACK");
    assert!(r.tenants[0].errors[0].contains("lock timeout"), "{:?}", r.tenants);
    assert_eq!(s.keys(), vec![k]);
}

/// Changes table-wide policies and grants, and TTL needs exclusive locks: one test, run alone.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn zz_policy_privilege_and_ttl() {
    let (t, mut c) = (tenant(), pg());
    let k = key(&t, "a");
    add_ref(&mut c, &t, &k).unwrap();
    let s = Store::new(std::slice::from_ref(&k));
    for (change, undo, why) in [
        ("CREATE POLICY v ON memory_items AS RESTRICTIVE FOR SELECT USING (false)",
         "DROP POLICY v ON memory_items", "rls_policy_unexpected"),
        ("ALTER POLICY memory_items_tenant_isolation ON memory_items USING (tenant_id::text = current_setting('app.tenant_id', true) AND memory_type <> 'semantic')",
         "ALTER POLICY memory_items_tenant_isolation ON memory_items USING (tenant_id::text = current_setting('app.tenant_id', true))",
         "rls_policy_unexpected"),
        ("REVOKE SELECT ON memory_items FROM CURRENT_USER",
         "GRANT SELECT ON memory_items TO CURRENT_USER", "permission denied"),
    ] {
        exec(&mut c, change);
        let r = gc(&s);
        exec(&mut c, undo);
        assert!(r.tenants[0].errors.first().is_some_and(|e| e.contains(why)), "{change}: {:?}", r.tenants);
        assert_eq!(s.keys().len(), 1, "{change}");
    }
    assert!(!gc(&s).failed(), "policies restored");
    ttl(&mut c);
}

fn ttl(c: &mut SqlxClient) {
    let month = |m: u32| format!("FOR VALUES FROM ('2020-0{m}-01') TO ('2020-0{}-01')", m + 1);
    let st = "memory_items_short_term";
    exec(c, "CREATE SCHEMA IF NOT EXISTS verify_other");
    for (name, parent, m) in [
        (format!("{st}_2020_01"), "memory_items_episodic", 1), // wrong parent
        (format!("verify_other.{st}_2020_02"), st, 2),         // wrong schema
        (format!("{st}_2020_03"), st, 3),                      // expired
        (format!("{st}_2020_04"), st, 4),                      // swapped while TTL waits
        (format!("{st}_2020_05"), st, 5),                      // RLS on: count unknown
        ("memory_items_episodic_2020_06".into(), "memory_items_episodic", 6), // cold: never dropped
    ] {
        exec(c, &format!("CREATE TABLE {name} PARTITION OF {parent} {}", month(m)));
    }
    exec(c, &format!("ALTER TABLE {st}_2020_05 ENABLE ROW LEVEL SECURITY"));
    exec(c, &format!("ALTER TABLE {st}_2020_05 FORCE ROW LEVEL SECURITY"));
    for m in [3, 3, 5] {
        let t = tenant(); // the count must cover every tenant
        with_tenant_tx(c, &t, |c| c.query(&format!(
            "INSERT INTO memory_items (tenant_id, memory_type, content, session_id, created_at) \
             VALUES ('{t}', 'short_term', 'x', 's', '2020-0{m}-10')"), &[])).unwrap();
    }
    let has = |c: &mut SqlxClient, n: &str| {
        exec(c, &format!("SELECT to_regclass('{n}') IS NOT NULL AS ok"))[0]["ok"] == true
    };
    // A clock at which nothing the ensure job created has expired.
    let now = DateTime::parse_from_rfc3339("2022-08-01T00:00:00Z").unwrap().with_timezone(&Utc);
    let dry = run_ttl(&mut pg(), now, true, None).unwrap();
    assert_eq!(dry.would_drop.len(), 3, "{dry:?}");
    assert!(has(c, &format!("{st}_2020_03")));

    let swapped = format!("{st}_2020_04");
    exec(c, "BEGIN");
    exec(c, &format!("ALTER TABLE {swapped} RENAME TO verify_moved"));
    exec(c, &format!("CREATE TABLE {swapped} (precious int)"));
    let r = thread::scope(|scope| {
        let run = scope.spawn(|| run_ttl(&mut pg(), now, false, None).unwrap());
        sleep_ms(1500);
        assert!(!run.is_finished(), "TTL must be waiting for the lock");
        exec(c, "COMMIT");
        run.join().unwrap()
    });
    assert_eq!(r.dropped, vec![
        json!({"name": format!("{st}_2020_03"), "kind": "short_term", "rows": 2}),
        json!({"name": format!("{st}_2020_05"), "kind": "short_term", "rows": null}),
    ], "{r:?}");
    assert_eq!(r.failed.len(), 1, "{r:?}");
    assert_eq!(r.failed[0]["name"], swapped);
    let reasons: Vec<_> = r.skipped.iter().map(|s| s["reason"].as_str().unwrap()).collect();
    assert!(reasons.contains(&"parent_mismatch") && reasons.contains(&"unexpected_schema"), "{r:?}");
    assert_eq!(r.needs_archive, vec!["memory_items_episodic_2020_06"]);
    for kept in [swapped.as_str(), "verify_moved", "memory_items_short_term_2020_01",
        "verify_other.memory_items_short_term_2020_02", "memory_items_episodic_2020_06"] {
        assert!(has(c, kept), "{kept}");
    }
    assert!(!has(c, &format!("{st}_2020_03")));
    assert!(run_ttl(&mut pg(), now, false, None).unwrap().dropped.is_empty(), "re-run");
}

fn insert_ckpt(c: &mut SqlxClient, t: &str, session: &str, user: &str, created: DateTime<Utc>, file: Option<&str>) {
    let run = format!("r-{session}-{user}");
    with_tenant_tx(c, t, |c| {
        c.query(
            "INSERT INTO agent_checkpoints (tenant_id, run_id, session_id, principal_id, seq, kind, content_ref, created_at) \
             VALUES ($1::uuid, $2, $3, $4, 0, 'final', $5, $6::timestamptz)",
            &[json!(t), json!(run), json!(session), json!(user), json!(file), json!(created.to_rfc3339())],
        )
    })
    .unwrap();
}

/// Checkpoints expire at 14 days; the ledger keeps erase judgement until 97 days.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn checkpoint_rows_expire_and_the_ledger_keeps_erase_judgement() {
    let now = Utc::now();
    let t_meta = tenant();
    let t_hidden = tenant(); // never written to tenant_meta
    let mut c = pg();
    let keep_at = now - Duration::days(CHECKPOINT_HOT_DAYS) + Duration::hours(1);
    let drop_at = now - Duration::days(CHECKPOINT_HOT_DAYS) - Duration::hours(1);
    insert_ckpt(&mut c, &t_meta, "keep", "alice", keep_at, None);
    insert_ckpt(&mut c, &t_meta, "gone", "bob", drop_at, None);
    insert_ckpt(&mut c, &t_hidden, "eval", "aura-eval", drop_at, None);
    with_tenant_tx(&mut c, &t_meta, |c| {
        c.query(
            "INSERT INTO memory_chat_sessions (tenant_id, session_id, principal_id, agent_name, agent_version, title) \
             VALUES ($1::uuid, 'chat', 'carol', 'a', '1', 'x')",
            &[json!(t_meta)],
        )
    })
    .unwrap();
    insert_ckpt(&mut c, &t_meta, "chat", "carol", drop_at, None);

    let dry = run_checkpoint_ttl(&mut pg(), now, true).unwrap();
    assert!(dry.failed.is_empty(), "{dry:?}");
    assert!(dry.would_delete >= 3, "{dry:?}");
    assert_eq!(count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoints"), 3);

    let r = run_checkpoint_ttl(&mut pg(), now, false).unwrap();
    assert!(r.failed.is_empty(), "{r:?}");
    assert!(r.deleted >= 3, "{r:?}");
    assert_eq!(count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoints WHERE session_id = 'keep'"), 1);
    assert_eq!(count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoints WHERE session_id = 'gone'"), 0);
    assert_eq!(count(&mut c, &t_hidden, "SELECT count(*) AS n FROM agent_checkpoints"), 0);
    assert_eq!(
        count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoint_participants WHERE session_id = 'gone' AND principal_id = 'bob'"),
        1
    );
    assert_eq!(
        count(&mut c, &t_hidden, "SELECT count(*) AS n FROM agent_checkpoint_participants WHERE principal_id = 'aura-eval'"),
        1
    );
    assert_eq!(
        count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoint_participants WHERE session_id = 'chat'"),
        0,
        "already in memory_chat_*"
    );
    let again = run_checkpoint_ttl(&mut pg(), now, false).unwrap();
    assert!(again.failed.is_empty() && again.deleted == 0, "{again:?}");

    // Ledger stays 97 days even if other rows remain; then it goes.
    with_tenant_tx(&mut c, &t_meta, |c| {
        c.query(
            "UPDATE agent_checkpoint_participants SET last_seen_at = $1::timestamptz WHERE session_id = 'gone'",
            &[json!((now - Duration::days(LEDGER_HOT_DAYS) + Duration::hours(1)).to_rfc3339())],
        )
    })
    .unwrap();
    let keep_ledger = run_checkpoint_ttl(&mut pg(), now, false).unwrap();
    assert_eq!(keep_ledger.ledger_deleted, 0, "{keep_ledger:?}");
    with_tenant_tx(&mut c, &t_meta, |c| {
        c.query(
            "UPDATE agent_checkpoint_participants SET last_seen_at = $1::timestamptz WHERE session_id = 'gone'",
            &[json!((now - Duration::days(LEDGER_HOT_DAYS) - Duration::hours(1)).to_rfc3339())],
        )
    })
    .unwrap();
    let drop_ledger = run_checkpoint_ttl(&mut pg(), now, false).unwrap();
    assert!(drop_ledger.ledger_deleted >= 1, "{drop_ledger:?}");
    assert_eq!(
        count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoint_participants WHERE session_id = 'gone'"),
        0
    );

    exec(&mut c, "INSERT INTO job_runs (job, state) VALUES ('compliance.reerase', 'queued')");
    insert_ckpt(&mut c, &t_meta, "blocked", "dave", drop_at, None);
    let blocked = run_checkpoint_ttl(&mut pg(), now, false).unwrap();
    assert_eq!(blocked.failed[0]["error"], "reerase_pending");
    assert_eq!(count(&mut c, &t_meta, "SELECT count(*) AS n FROM agent_checkpoints WHERE session_id = 'blocked'"), 1);
    exec(&mut c, "DELETE FROM job_runs WHERE job = 'compliance.reerase'");
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn expired_checkpoint_leaves_the_object_to_gc() {
    let (t, mut c) = (tenant(), pg());
    let k = key(&t, "ckpt");
    let now = Utc::now();
    insert_ckpt(
        &mut c,
        &t,
        "s",
        "p",
        now - Duration::days(CHECKPOINT_HOT_DAYS) - Duration::hours(1),
        Some(&format!("s3://aura-content/{k}")),
    );
    let s = Store::new(std::slice::from_ref(&k));
    assert_eq!(gc(&s).tenants[0].live, 1);
    let r = run_checkpoint_ttl(&mut pg(), now, false).unwrap();
    assert!(r.failed.is_empty() && r.deleted >= 1, "{r:?}");
    let after = gc(&s);
    assert!(!after.failed() && after.tenants[0].deleted == vec![k.clone()], "{:?}", after.tenants);
}
