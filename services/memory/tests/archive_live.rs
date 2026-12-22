//! Archive against a real Postgres (locks, RLS, triggers, the SQL itself); S3 is a fake, to stop the
//! job at exact moments. Run through `deploy/scripts/smoke-memory-lifecycle.sh` (throwaway database).

use aura_memory::archive::{run_archive, ArchiveStore, Report};
use aura_memory::archive_file::{decode, text, Row, COLUMNS};
use aura_memory::object_gc::{run_object_gc, ObjectStore};
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use aura_s3::{Object, Page, S3Error};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;
use std::thread;

fn pg() -> SqlxClient {
    let dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}
fn exec(sql: &str) -> Vec<Value> {
    pg().query(sql, &[]).unwrap_or_else(|e| panic!("{sql}: {e}"))
}
/// `{t}` = tenant id; each `;;`-separated part is one statement of one tenant transaction.
fn on(t: &str, sql: &str) -> Vec<Value> {
    let sql = sql.replace("{t}", t);
    with_tenant_tx(&mut pg(), t, |c| {
        let mut last = vec![];
        for s in sql.split(";;").filter(|s| !s.trim().is_empty()) {
            last = c.query(s, &[])?;
        }
        Ok(last)
    })
    .unwrap_or_else(|e| panic!("{sql}: {e}"))
}
fn n(t: &str, from: &str) -> i64 {
    on(t, &format!("SELECT count(*) AS n FROM {from}"))[0]["n"].as_i64().unwrap()
}
fn tenant() -> String {
    uuid::Uuid::now_v7().to_string()
}
/// One cold month per test.
fn month(year: u32) -> String {
    let name = format!("memory_items_episodic_{year}_03");
    exec(&format!("CREATE TABLE {name} PARTITION OF memory_items_episodic FOR VALUES FROM ('{year}-03-01') TO ('{year}-04-01')"));
    name
}
fn exists(table: &str) -> bool {
    exec(&format!("SELECT to_regclass('public.{table}') IS NOT NULL AS ok"))[0]["ok"] == true
}
fn add(t: &str, year: u32, count: u32, session: &str) {
    on(t, &format!("INSERT INTO memory_items (tenant_id, memory_type, content, session_id, principal_id, created_at)
        SELECT '{{t}}', 'episodic', 'c' || i, '{session}', 'u', timestamptz '{year}-03-02 03:04:05.678901+00' + i * interval '1 second'
        FROM generate_series(1, {count}) i"));
}

type Hook = Box<dyn FnMut(&str)>;
#[derive(Default)]
struct Store {
    files: Rc<RefCell<BTreeMap<String, Vec<u8>>>>,
    /// Runs inside every PUT, i.e. between reading the rows and dropping them.
    on_put: RefCell<Option<Hook>>,
    refuse_put: Cell<bool>,
    damage: Cell<bool>,
    /// HEAD answers this many times, then S3 is down.
    heads_left: Cell<Option<u32>>,
}
impl Store {
    fn keys(&self, t: &str) -> Vec<String> {
        self.files.borrow().keys().filter(|k| k.contains(&format!("{t}/archive/"))).cloned().collect()
    }
    fn rows(&self, t: &str) -> Vec<Row> {
        self.keys(t).iter().flat_map(|k| decode(self.files.borrow()[k].clone()).unwrap()).collect()
    }
    /// Only this month: other tests leave their own partitions behind.
    fn run(&self, name: &str) -> Result<Value, String> {
        let r = run_archive(&mut pg(), self, Utc::now(), false, None).unwrap();
        find(&r, name)
    }
}
fn find(r: &Report, name: &str) -> Result<Value, String> {
    if let Some(v) = r.archived.iter().chain(&r.would_archive).find(|v| v["name"] == name) {
        return Ok(v.clone());
    }
    Err(r.failed.iter().find(|v| v["name"] == name).unwrap_or_else(|| panic!("{name}: {r:?}"))["error"].to_string())
}
impl ObjectStore for Store {
    fn list(&self, prefix: &str, delim: Option<&str>, _: Option<&str>) -> Result<Page, S3Error> {
        let files = self.files.borrow();
        if delim.is_some() {
            let prefixes: BTreeSet<_> = files.keys().map(|k| format!("{}/", &k[..44])).collect();
            return Ok(Page { prefixes: prefixes.into_iter().collect(), ..Page::default() });
        }
        let objects = files.keys().filter(|k| k.starts_with(prefix));
        Ok(Page { objects: objects.map(|k| object(k, &files[k])).collect(), ..Page::default() })
    }
    fn head(&self, key: &str) -> Result<Option<Object>, S3Error> {
        match self.heads_left.get() {
            Some(0) => return Err(S3Error::Status(503)),
            n => self.heads_left.set(n.map(|n| n - 1)),
        }
        Ok(self.files.borrow().get(key).map(|b| object(key, b)))
    }
    fn delete_if_match(&self, key: &str, _: &str) -> Result<(), S3Error> {
        self.files.borrow_mut().remove(key);
        Ok(())
    }
}
/// The ETag follows the content, as in S3.
fn object(key: &str, body: &[u8]) -> Object {
    let mut h = DefaultHasher::new();
    body.hash(&mut h);
    let last_modified = DateTime::from_timestamp(1_600_000_000, 0).unwrap();
    Object { key: key.into(), last_modified, etag: h.finish().to_string() }
}
impl ArchiveStore for Store {
    fn put(&self, key: &str, body: &[u8]) -> Result<(), S3Error> {
        if self.refuse_put.get() {
            return Err(S3Error::Status(503));
        }
        self.files.borrow_mut().insert(key.into(), body.to_vec());
        if let Some(f) = self.on_put.borrow_mut().as_mut() {
            f(key);
        }
        Ok(())
    }
    fn get(&self, key: &str) -> Result<Vec<u8>, S3Error> {
        let mut body = self.files.borrow().get(key).cloned().ok_or(S3Error::Status(404))?;
        if self.damage.get() {
            body[10] ^= 1;
        }
        Ok(body)
    }
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn every_row_and_value_moves_and_referenced_files_survive_gc() {
    let (a, b, name) = (tenant(), tenant(), month(2011));
    // More than one page (500), and a second tenant in the same table.
    add(&a, 2011, 1203, "s");
    add(&b, 2011, 500, "s");
    on(&a, "INSERT INTO memory_items (id, tenant_id, principal_id, agent_id, session_id, run_id, memory_type, content, metadata,
              confidence, source_event_id, supersedes_id, valid_from, valid_until, created_at, updated_at)
            VALUES ('ffffffff-0000-4000-8000-000000000001', '{t}', 'p', 'ag', 's2', 'r', 'episodic', E'가\\n\\U0001F600',
              '{\"content_ref\": {\"key\": \"tenants/{t}/refs/x\"}, \"n\": 12345678901234567890.5}', 0.1,
              '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003',
              '2011-03-01 00:00:00.000001+00', '2012-01-01', '2011-03-31 23:59:59.999999+00', '2013-01-01 00:00:00.1+09');;
            INSERT INTO memory_embeddings (tenant_id, item_id, memory_type, model, version, model_key, dims, embedding)
            VALUES ('{t}', 'ffffffff-0000-4000-8000-000000000001', 'episodic', 'BAAI/bge-m3', '1', 'BAAI/bge-m3:1', 1024,
              array_fill(0.5, ARRAY[1024])::halfvec)");
    let before = on(&a, "SELECT string_agg(content || created_at::text, ',' ORDER BY id) AS x FROM memory_items WHERE session_id = 's'")[0]["x"].clone();
    let s = Store::default();
    s.files.borrow_mut().insert(format!("tenants/{a}/refs/x"), vec![]);
    s.files.borrow_mut().insert(format!("tenants/{a}/refs/unused"), vec![]);

    let dry = run_archive(&mut pg(), &s, Utc::now(), true, None).unwrap();
    assert_eq!(find(&dry, &name).unwrap(), json!({"name": name, "rows": 1704, "tenants": 2}));
    assert!(exists(&name) && s.keys(&a).is_empty());

    let done = s.run(&name).unwrap();
    assert_eq!(done, json!({"name": name, "rows": 1704, "tenants": 2, "files": 2, "embeddings_deleted": 1}));
    assert!(!exists(&name));
    assert_eq!((n(&a, "memory_items"), n(&b, "memory_items"), n(&a, "memory_embeddings")), (0, 0, 0));
    let rows = s.rows(&a);
    assert_eq!((rows.len(), s.rows(&b).len()), (1204, 500));
    assert!(rows.iter().all(|r| text(r, "tenant_id") == Some(&a)));
    // Compared through PG's own rendering, not through the job's.
    let mut plain: Vec<_> = rows.iter().filter(|r| text(r, "session_id") == Some("s")).collect();
    plain.sort_by_key(|r| text(r, "id"));
    let at = |r: &Row, c: &str| r[COLUMNS.iter().position(|x| x.name == c).unwrap()].clone();
    let after: Vec<String> = plain
        .iter()
        .map(|r| {
            let t = DateTime::from_timestamp_micros(at(r, "created_at").as_i64().unwrap()).unwrap();
            format!("{}{}+00", text(r, "content").unwrap(), t.format("%Y-%m-%d %H:%M:%S%.6f"))
        })
        .collect();
    assert_eq!(json!(after.join(",")), before);
    let full = rows.iter().find(|r| text(r, "session_id") == Some("s2")).unwrap();
    let us = |s: &str| json!(DateTime::parse_from_rfc3339(s).unwrap().timestamp_micros());
    assert_eq!(
        full,
        &vec![
            json!("ffffffff-0000-4000-8000-000000000001"), json!(a), json!("p"), json!("ag"), json!("s2"), json!("r"),
            json!("episodic"), json!("가\n\u{1f600}"),
            json!(format!(r#"{{"n": 12345678901234567890.5, "content_ref": {{"key": "tenants/{a}/refs/x"}}}}"#)),
            json!(f64::from(0.1f32)), json!("00000000-0000-4000-8000-000000000002"), json!("00000000-0000-4000-8000-000000000003"),
            us("2011-03-01T00:00:00.000001Z"), us("2012-01-01T00:00:00Z"), us("2011-03-31T23:59:59.999999Z"), us("2012-12-31T15:00:00.1Z"),
        ]
    );
    // GC long after: the file an archived row points to stays, the other one goes.
    let gc = run_object_gc(&mut pg(), &s, Utc::now(), false).unwrap();
    assert!(s.files.borrow().contains_key(&format!("tenants/{a}/refs/x")));
    assert!(!s.files.borrow().contains_key(&format!("tenants/{a}/refs/unused")), "{gc:?}");
    // A repeat changes nothing.
    let keys = s.keys(&a);
    let r = run_archive(&mut pg(), &s, Utc::now(), false, None).unwrap();
    assert!(!r.to_json().to_string().contains(&name));
    assert_eq!(s.keys(&a), keys);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn rows_that_change_during_the_export_stop_the_drop() {
    let (t, name) = (tenant(), month(2012));
    add(&t, 2012, 3, "s");
    for (change, left) in [
        ("DELETE FROM memory_items WHERE content = 'c1'", 2), // an erasure
        ("UPDATE memory_items SET valid_until = now() WHERE content = 'c2'", 2),
        ("INSERT INTO memory_items (tenant_id, memory_type, content, created_at) VALUES ('{t}', 'episodic', 'late', '2012-03-09')", 3),
    ] {
        let (s, tenant) = (Store::default(), t.clone());
        *s.on_put.borrow_mut() = Some(Box::new(move |_| {
            on(&tenant, change);
        }));
        let e = s.run(&name).unwrap_err();
        assert!(e.contains("partition_rows_changed_during_archive"), "{change}: {e}");
        assert_eq!(n(&t, "memory_items"), left);
        // The copy taken before the change must not stay around.
        assert!(s.keys(&t).is_empty() && n(&t, "memory_archive_files") == 0);
    }
    let s = Store::default();
    s.run(&name).unwrap();
    let mut got: Vec<String> = s.rows(&t).iter().map(|r| text(r, "content").unwrap().into()).collect();
    got.sort();
    assert_eq!(got, ["c2", "c3", "late"]);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn an_open_write_is_waited_for_and_not_lost() {
    let (t, name) = (tenant(), month(2013));
    add(&t, 2013, 2, "s");
    let mut c = pg();
    c.query("BEGIN", &[]).unwrap();
    c.query(&format!("SELECT set_config('app.tenant_id', '{t}', true)"), &[]).unwrap();
    c.query(&format!("INSERT INTO memory_items (tenant_id, memory_type, content, created_at) VALUES ('{t}', 'episodic', 'open', '2013-03-09')"), &[]).unwrap();
    let e = thread::scope(|scope| {
        let run = scope.spawn(|| Store::default().run(&name));
        thread::sleep(std::time::Duration::from_millis(1500));
        assert!(!run.is_finished(), "must be waiting for the writer");
        c.query("COMMIT", &[]).unwrap();
        run.join().unwrap().unwrap_err()
    });
    assert!(e.contains("partition_rows_changed_during_archive"), "{e}");
    assert_eq!(n(&t, "memory_items"), 3);
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn a_file_that_is_not_proven_good_never_replaces_the_rows() {
    let (t, name) = (tenant(), month(2014));
    add(&t, 2014, 2, "s");
    let s = Store::default();
    s.refuse_put.set(true);
    assert!(s.run(&name).unwrap_err().contains("s3_status:503"));
    s.refuse_put.set(false);
    s.damage.set(true);
    assert!(s.run(&name).unwrap_err().contains("archive_file_differs_after_write"));
    s.damage.set(false);
    // An erasure throws the unfinished file away while the job is still running.
    let tenant = t.clone();
    let b = {
        let other = "ffffffff-ffff-7fff-8fff-ffffffffffff"; // exported last
        add(other, 2014, 1, "s");
        other
    };
    *s.on_put.borrow_mut() = Some(Box::new(move |key| {
        if key.contains(b) {
            on(&tenant, "DELETE FROM memory_archive_files WHERE state = 'writing'");
        }
    }));
    assert!(s.run(&name).unwrap_err().contains("archive_file_discarded"));
    *s.on_put.borrow_mut() = None;
    assert_eq!((n(&t, "memory_items"), exists(&name)), (2, true));

    // A run that died after writing: its file goes. An object nobody recorded is left alone.
    s.files.borrow_mut().clear();
    let (dead, stranger) = (format!("tenants/{t}/archive/dead"), format!("tenants/{t}/archive/stranger"));
    on(&t, &format!("INSERT INTO memory_archive_files (tenant_id, object_key, partition_name) VALUES ('{{t}}', '{dead}', 'x')"));
    s.files.borrow_mut().insert(dead.clone(), vec![]);
    s.files.borrow_mut().insert(stranger.clone(), vec![]);
    s.run(&name).unwrap();
    assert!(!s.files.borrow().contains_key(&dead) && s.files.borrow().contains_key(&stranger));
    assert_eq!((n(&t, "memory_archive_files WHERE state = 'archived'"), n(&t, "memory_archive_files")), (1, 1));
}

#[test]
#[ignore = "needs a throwaway Postgres"]
fn anything_that_would_be_lost_is_refused() {
    let (t, name) = (tenant(), month(2015));
    add(&t, 2015, 1, "s");
    let s = Store::default();
    for (change, undo, why) in [
        ("ALTER TABLE memory_items ADD COLUMN brand_new text", "ALTER TABLE memory_items DROP COLUMN brand_new", "table_columns_changed"),
        ("ALTER TABLE {p} ENABLE ROW LEVEL SECURITY;;ALTER TABLE {p} FORCE ROW LEVEL SECURITY",
         "ALTER TABLE {p} DISABLE ROW LEVEL SECURITY;;ALTER TABLE {p} NO FORCE ROW LEVEL SECURITY", "rows_hidden_by_rls"),
        ("CREATE VIEW verify_dep AS SELECT id FROM {p}", "DROP VIEW verify_dep", "depend"),
    ] {
        let run = |sql: &str| sql.replace("{p}", &name).split(";;").for_each(|q| { exec(q); });
        run(change);
        let e = s.run(&name);
        run(undo);
        let e = e.unwrap_err();
        assert!(e.contains(why), "{change}: {e}");
        assert_eq!((n(&t, "memory_items"), s.keys(&t).len()), (1, 0), "{change}");
    }
    // The row's file is already being deleted: a copy that points to nothing must not become the only one.
    on(&t, "UPDATE memory_items SET metadata = '{\"content_ref\": {\"key\": \"tenants/{t}/refs/x\"}}';;
            INSERT INTO memory_object_deletions (tenant_id, object_key, state, etag, last_modified, claimed_at)
            VALUES ('{t}', 'tenants/{t}/refs/x', 'pending', 'e', now(), now())");
    assert!(s.run(&name).unwrap_err().contains("content_ref_object_deleted"));
    on(&t, "DELETE FROM memory_object_deletions");
    s.run(&name).unwrap();
    assert_eq!(n(&t, "memory_content_refs WHERE ref_kind = 'archive'"), 1);
}

/// S3 lost or replaced a file after it was verified, or cannot say: the partition is still the original.
#[test]
#[ignore = "needs a throwaway Postgres"]
fn files_are_checked_again_right_before_the_drop() {
    let (a, name) = (tenant(), month(2016));
    let b = "ffffffff-ffff-7fff-8fff-fffffffffffe"; // exported last
    add(&a, 2016, 2, "s");
    add(b, 2016, 1, "s");
    for (why, change) in [
        ("archive_object_missing", None),
        ("archive_object_changed", Some(&b"other bytes"[..])),
    ] {
        let s = Store::default();
        let (files, first) = (s.files.clone(), a.clone());
        // The first tenant's file is finished and verified when the last one is written.
        *s.on_put.borrow_mut() = Some(Box::new(move |key| {
            if key.contains(b) {
                let mut files = files.borrow_mut();
                let k = files.keys().find(|k| k.contains(&first)).unwrap().clone();
                match change {
                    None => drop(files.remove(&k)),
                    Some(body) => drop(files.insert(k, body.to_vec())),
                }
            }
        }));
        assert!(s.run(&name).unwrap_err().contains(why));
        assert_eq!((n(&a, "memory_items"), n(b, "memory_items"), exists(&name)), (2, 1, true), "{why}");
        for table in ["memory_archive_files", "memory_archive_subjects", "memory_content_refs"] {
            assert_eq!(n(&a, table), 0, "{why}: {table}");
        }
    }
    let s = Store::default();
    s.heads_left.set(Some(3)); // one per file while writing, then one of the two final checks
    assert!(s.run(&name).unwrap_err().contains("s3_status:503"));
    assert_eq!((n(&a, "memory_items"), n(b, "memory_items"), exists(&name)), (2, 1, true));

    s.heads_left.set(None);
    s.run(&name).unwrap();
    assert!(!exists(&name));
    assert_eq!(on(&a, "SELECT principal_id, row_count FROM memory_archive_subjects"), [json!({"principal_id": "u", "row_count": 2})]);
}
