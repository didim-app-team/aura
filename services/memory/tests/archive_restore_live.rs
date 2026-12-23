//! Archive files → a second, empty database → the same rows as before. Real job, real S3 client, real
//! object store; run through `deploy/scripts/smoke-memory-archive-restore.sh`, which creates and removes
//! both databases and the store. Not a restore service: this only proves that the files are complete.

use aura_memory::archive::run_archive;
use aura_memory::archive_file::{decode, Kind, Row, COLUMNS};
use aura_memory::pg_dsn::{database_url, pooler_dsn_from_env};
use aura_memory::s3_env::s3_env_from_env;
use aura_memory::sqlx_client::SqlxClient;
use aura_memory::store::{with_tenant_tx, PgClient};
use aura_s3::S3Client;
use chrono::Utc;
use serde_json::{json, Map, Value};

const PART: &str = "memory_items_episodic_2020_02";

fn db(name: &str) -> SqlxClient {
    let mut dsn = pooler_dsn_from_env().unwrap().expect("AURA_DATABASE_* required");
    dsn.database = std::env::var(name).unwrap_or_else(|_| panic!("{name} required"));
    assert!(dsn.database.starts_with("aura_verify"), "refusing database {}", dsn.database);
    SqlxClient::connect_blocking(&database_url(&dsn)).unwrap()
}
fn exec(c: &mut SqlxClient, sql: &str) -> Vec<Value> {
    c.query(sql, &[]).unwrap_or_else(|e| panic!("{sql}: {e}"))
}
/// Every column of every row as PG itself prints it, the generated search column included.
fn dump(c: &mut SqlxClient) -> Vec<String> {
    let rows = exec(c, &format!("SELECT i::text AS r FROM {PART} i ORDER BY i.tenant_id, i.id, i.created_at"));
    rows.iter().map(|r| r["r"].as_str().unwrap().to_string()).collect()
}
fn month(c: &mut SqlxClient) {
    exec(c, &format!("CREATE TABLE {PART} PARTITION OF memory_items_episodic
        FOR VALUES FROM ('2020-02-01 00:00+00') TO ('2020-03-01 00:00+00')"));
}

fn seed(c: &mut SqlxClient, t: &str) {
    let insert = "INSERT INTO memory_items (tenant_id, memory_type, principal_id, agent_id, session_id, run_id, content, metadata,
        confidence, source_event_id, supersedes_id, valid_from, valid_until, created_at, updated_at)";
    with_tenant_tx(c, t, |c| {
        // Each nullable column is NULL in some rows; more rows than one page of the job.
        c.query(&format!("{insert} SELECT '{t}', 'episodic', CASE WHEN i % 2 = 0 THEN 'u' || i % 9 END, CASE WHEN i % 3 = 0 THEN 'a' END,
            CASE WHEN i % 5 > 0 THEN 's' || i % 40 END, CASE WHEN i % 7 = 0 THEN 'r' || i END, '대화 ' || md5(i::text) || E'\\n\\t\"\\\\ 끝',
            jsonb_build_object('n', i / 7.0, 'k', ARRAY[NULL, 'x'], 'o', '{{}}'::jsonb), CASE WHEN i % 4 = 0 THEN random()::real END,
            CASE WHEN i % 11 = 0 THEN gen_random_uuid() END, CASE WHEN i % 13 = 0 THEN gen_random_uuid() END,
            '2020-02-01+00'::timestamptz + random() * interval '20 days', CASE WHEN i % 6 = 0 THEN now() END,
            '2020-02-01+00'::timestamptz + random() * interval '28 days', now() FROM generate_series(1, 1700) i"), &[])?;
        // Edges of the types and of the month.
        for (content, meta, conf, at) in [
            ("''", "{}", "0", "2020-02-01 00:00:00+00"),
            ("' '", r#"{"big": 123456789012345678901234567890.123456789, "e": "\\u00e9\\n"}"#, "'1e-45'", "2020-02-29 23:59:59.999999+00"),
            ("repeat('가', 300000)", r#"[1, null, "a"]"#, "'3.4028235e38'", "2020-02-29 12:00:00.000001+00"),
            ("E'\\U0001F600\\u200d\\r\\n'", r#""text""#, "'-0'", "2020-02-10 00:00:00.1+00"),
        ] {
            c.query(&format!("{insert} VALUES ('{t}', 'episodic', '', '', '', '', {content}, '{meta}', {conf}, NULL, NULL,
                '0001-01-01+00', '9999-12-31 23:59:59.999999+00', '{at}', '1969-12-31 23:59:59.5+00')"), &[])?;
        }
        Ok(())
    })
    .unwrap();
}

/// What a person restoring by hand would do, in SQL. Two traps: `bigint * interval` goes through a double
/// and rounds far-away times, and `jsonb` turns -0 into 0 (hence `json`).
fn restore(c: &mut SqlxClient, tenant: &str, rows: &[Row]) {
    let names: Vec<&str> = COLUMNS.iter().map(|c| c.name).collect();
    let (mut types, mut values) = (Vec::new(), Vec::new());
    for c in COLUMNS {
        let n = c.name;
        let (ty, value) = match (n, c.kind) {
            ("memory_type", _) => ("text", format!("r.{n}::memory_type")),
            (_, Kind::Json) => ("text", format!("r.{n}::jsonb")),
            (_, Kind::Time) => ("bigint", format!(
                "timestamptz 'epoch' + r.{n} / 1000000 * interval '1 second' + r.{n} % 1000000 * interval '1 microsecond'"
            )),
            (_, Kind::Real) => ("real", format!("r.{n}")),
            (_, Kind::Text) if matches!(n, "id" | "tenant_id" | "source_event_id" | "supersedes_id") => ("uuid", format!("r.{n}")),
            (_, Kind::Text) => ("text", format!("r.{n}")),
        };
        types.push(format!("{n} {ty}"));
        values.push(value);
    }
    let sql = format!(
        "INSERT INTO memory_items ({}) SELECT {} FROM json_to_recordset($1::text::json) AS r({})",
        names.join(", "),
        values.join(", "),
        types.join(", ")
    );
    for some in rows.chunks(500) {
        let some: Vec<Value> = some
            .iter()
            .map(|r| Value::Object(names.iter().map(|n| n.to_string()).zip(r.iter().cloned()).collect::<Map<_, _>>()))
            .collect();
        with_tenant_tx(c, tenant, |c| c.query(&sql, &[json!(json!(some).to_string())])).unwrap();
    }
}

#[test]
#[ignore = "needs throwaway databases and object store"]
fn restored_rows_equal_the_originals() {
    let (mut src, mut dst) = (db("AURA_DATABASE_NAME"), db("AURA_RESTORE_DATABASE_NAME"));
    let env = s3_env_from_env().expect("AURA_S3_* required");
    assert!(env.endpoint.contains("localhost"), "refusing object store {}", env.endpoint);
    let s3 = S3Client::new(&env.endpoint, &env.region, &env.access_key_id, &env.secret_access_key, "aura-content");
    let tenants = [uuid::Uuid::now_v7().to_string(), uuid::Uuid::now_v7().to_string()];
    month(&mut src);
    for t in &tenants {
        seed(&mut src, t);
    }
    let before = dump(&mut src);
    assert_eq!(before.len(), 2 * 1704);

    let r = run_archive(&mut src, &s3, Utc::now(), false, None).unwrap();
    assert!(r.failed.is_empty() && r.archived.len() == 1, "{r:?}");
    assert_eq!(exec(&mut src, &format!("SELECT to_regclass('{PART}') IS NULL AS gone"))[0]["gone"], true);

    // From here on only the object store is used, not the source database.
    month(&mut dst);
    for t in &tenants {
        let files = s3.list(&format!("tenants/{t}/archive/"), None, None).unwrap().objects;
        assert!(!files.is_empty());
        for f in files {
            restore(&mut dst, t, &decode(s3.get(&f.key).unwrap()).unwrap());
        }
    }
    let after = dump(&mut dst);
    assert_eq!(after.len(), before.len());
    for (a, b) in after.iter().zip(&before) {
        assert!(a == b, "restored: {:.400}\noriginal: {:.400}", a, b);
    }
    // The restored rows are usable, not only equal: found by full-text search under RLS.
    let found = with_tenant_tx(&mut dst, &tenants[0], |c| {
        c.query("SELECT count(*) AS n FROM memory_items WHERE content_tsv @@ to_tsquery('simple', '대화')", &[])
    });
    assert_eq!(found.unwrap()[0]["n"], 1700);
    // The comparison does see a one-character difference.
    with_tenant_tx(&mut dst, &tenants[0], |c| c.query("UPDATE memory_items SET agent_id = 'b' WHERE run_id = 'r21'", &[])).unwrap();
    assert_ne!(dump(&mut dst), before);

    // What the check before the drop relies on: this store changes the ETag with the content.
    let key = format!("tenants/{}/archive/etag", tenants[0]);
    let etag = |body: &[u8]| {
        s3.put(&key, body).unwrap();
        s3.head(&key).unwrap().unwrap().etag
    };
    assert_ne!(etag(b"one"), etag(b"two"));
    s3.delete_if_match(&key, &etag(b"one")).unwrap();
    assert_eq!(s3.head(&key).unwrap(), None);
}
