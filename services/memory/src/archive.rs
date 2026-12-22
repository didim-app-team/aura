//! `aura.tasks.memory.archive` — cold `episodic` months → Parquet → DROP (deploy/docs/memory-archive.md).
//!
//! 1. Per tenant and part: reserve the key, write the file, read it back and compare every row.
//! 2. Register the `refs/` files those rows point to, so object GC keeps them.
//! 3. In one transaction, with writes to the partition blocked: the partition still holds exactly the
//!    exported rows, every record is still there, and S3 still has exactly the verified objects → files
//!    become `archived` → DROP.
//!
//! Until 3 commits, PG is the only truth and the files are garbage that the next run removes. That is
//! also what keeps a concurrent erasure safe: whatever it changes makes the comparison in 3 fail.

use crate::archive_file::{decode, encode, text, Kind, Row, COLUMNS};
use crate::job_runs;
use crate::object_gc::{list_tenants, ObjectStore};
use crate::store::{with_tenant_tx, PgClient, StoreError};
use crate::ttl::{self, decide, parse_partition, Action, Partition, LIST_PARTITIONS_SQL, LOCK_TIMEOUT_SQL, SCHEMA};
use aura_s3::{S3Client, S3Error};
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

const PARENT: &str = "memory_items_episodic";
const PAGE_ROWS: usize = 500;
/// One file = one request and one buffer.
const PART_ROWS: usize = 50_000;
const PART_BYTES: usize = 16 << 20;
/// Each reference takes a lock until commit; the lock table is shared by the whole server.
const REF_BATCH: usize = 500;
const FINAL_TRIES: usize = 3;

pub trait ArchiveStore: ObjectStore {
    fn put(&self, key: &str, body: &[u8]) -> Result<(), S3Error>;
    fn get(&self, key: &str) -> Result<Vec<u8>, S3Error>;
}

impl ArchiveStore for S3Client {
    fn put(&self, key: &str, body: &[u8]) -> Result<(), S3Error> {
        S3Client::put(self, key, body)
    }
    fn get(&self, key: &str) -> Result<Vec<u8>, S3Error> {
        S3Client::get(self, key)
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
    pub dry_run: bool,
    pub archived: Vec<Value>,
    /// Dry run only.
    pub would_archive: Vec<Value>,
    pub kept: Vec<String>,
    /// Unexpected name or bounds: never touched, always reported.
    pub skipped: Vec<Value>,
    pub failed: Vec<Value>,
}

impl Report {
    pub fn to_json(&self) -> Value {
        json!({
            "dry_run": self.dry_run,
            "archived": self.archived,
            "would_archive": self.would_archive,
            "kept": self.kept,
            "skipped": self.skipped,
            "failed": self.failed,
        })
    }
}

fn err(e: impl std::fmt::Display) -> StoreError {
    StoreError::QueryFailed(e.to_string())
}

fn str_of<'a>(row: &'a Value, col: &str) -> &'a str {
    row.get(col).and_then(Value::as_str).unwrap_or("")
}

fn int_of(row: &Value, col: &str) -> Result<i64, StoreError> {
    row.get(col).and_then(Value::as_i64).ok_or_else(|| err(format!("{col}_missing")))
}

/// A never-used key: a file is never overwritten, so a row in `memory_archive_files` always describes
/// the bytes that are there.
pub fn new_key(tenant: &str, partition: &str) -> String {
    let month = partition.trim_start_matches("memory_items_episodic_").replace('_', "/");
    format!("tenants/{tenant}/archive/episodic/{month}/{partition}-{}.parquet", uuid::Uuid::now_v7())
}

/// Committed before the object is written, so a crash cannot leave an object nobody knows about.
pub fn reserve<C: PgClient>(c: &mut C, tenant: &str, key: &str, partition: &str) -> Result<(), StoreError> {
    c.query(
        "INSERT INTO memory_archive_files (tenant_id, object_key, partition_name) VALUES ($1::uuid, $2, $3)",
        &[json!(tenant), json!(key), json!(partition)],
    )
    .map(|_| ())
}

/// Hold the reservation until commit. Gone = an erasure or another run has thrown the file away.
pub fn hold<C: PgClient>(c: &mut C, key: &str, state: &str) -> Result<bool, StoreError> {
    let sql = "SELECT 1 AS n FROM memory_archive_files WHERE object_key = $1 AND state = $2 FOR UPDATE";
    Ok(!c.query(sql, &[json!(key), json!(state)])?.is_empty())
}

/// The person a row names. `erase` and the index below must agree on this.
pub fn named(row: &Row) -> Option<&str> {
    text(row, "principal_id").filter(|p| !p.is_empty() && *p != "unknown")
}

/// Write the file, read it back, and only then say it exists. Caller holds the reservation.
/// Returns the ETag of the object that was compared, for `check_stored`.
pub fn write_file<C: PgClient, S: ArchiveStore>(c: &mut C, s3: &S, key: &str, rows: &[Row]) -> Result<String, StoreError> {
    let body = encode(rows).map_err(err)?;
    s3.put(key, &body).map_err(err)?;
    // Before the read: whatever replaces the object after this has another ETag or fails the comparison.
    let stored = s3.head(key).map_err(err)?.ok_or_else(|| err("archive_object_missing"))?;
    let back = s3.get(key).map_err(err)?;
    if back != body || decode(back).map_err(err)? != rows {
        return Err(err("archive_file_differs_after_write"));
    }
    let sha: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
    c.query(
        "UPDATE memory_archive_files SET row_count = $2::bigint, sha256 = $3 WHERE object_key = $1",
        &[json!(key), json!(rows.len()), json!(sha)],
    )?;
    // An erase request has to find people who are nowhere else any more.
    let mut people: BTreeMap<&str, usize> = BTreeMap::new();
    for p in rows.iter().filter_map(named) {
        *people.entry(p).or_default() += 1;
    }
    c.query(
        "INSERT INTO memory_archive_subjects (tenant_id, object_key, principal_id, row_count) \
         SELECT f.tenant_id, f.object_key, p.key, p.value::bigint \
         FROM memory_archive_files f, jsonb_each_text($2::jsonb) p WHERE f.object_key = $1",
        &[json!(key), json!(people)],
    )?;
    Ok(stored.etag)
}

/// The objects are still the ones that were read back and compared.
fn check_stored<S: ObjectStore>(s3: &S, files: &[(String, String)]) -> Result<(), StoreError> {
    for (key, etag) in files {
        match s3.head(key).map_err(err)? {
            None => return Err(err("archive_object_missing")),
            Some(o) if o.etag != *etag => return Err(err("archive_object_changed")),
            Some(_) => {}
        }
    }
    Ok(())
}

/// Rows of an archived file, checked against the recorded hash.
pub fn read_file<C: PgClient, S: ArchiveStore>(c: &mut C, s3: &S, key: &str) -> Result<Vec<Row>, StoreError> {
    let rec = c.query("SELECT sha256 FROM memory_archive_files WHERE object_key = $1", &[json!(key)])?;
    let body = s3.get(key).map_err(err)?;
    let sha: String = Sha256::digest(&body).iter().map(|b| format!("{b:02x}")).collect();
    if rec.first().map(|r| str_of(r, "sha256")) != Some(&sha) {
        return Err(err("archive_file_hash_mismatch"));
    }
    decode(body).map_err(err)
}

/// Delete up to 100 files that are not `archived`; call until 0. Runs inside a tenant transaction and
/// waits for whoever is writing one of them.
pub fn discard_some<C: PgClient, S: ObjectStore>(c: &mut C, s3: &S) -> Result<usize, StoreError> {
    c.query(LOCK_TIMEOUT_SQL, &[])?;
    let rows = c.query(
        "SELECT object_key FROM memory_archive_files WHERE state <> 'archived' ORDER BY object_key LIMIT 100 FOR UPDATE",
        &[],
    )?;
    for r in &rows {
        let key = str_of(r, "object_key");
        if let Some(o) = s3.head(key).map_err(err)? {
            s3.delete_if_match(key, &o.etag).map_err(err)?;
        }
        c.query("DELETE FROM memory_content_refs WHERE ref_kind = 'archive' AND ref_id = $1", &[json!(key)])?;
        c.query("DELETE FROM memory_archive_files WHERE object_key = $1", &[json!(key)])?;
    }
    Ok(rows.len())
}

fn discard<C: PgClient, S: ObjectStore>(pg: &mut C, s3: &S, tenant: &str) -> Result<(), StoreError> {
    while with_tenant_tx(pg, tenant, |c| discard_some(c, s3))? > 0 {}
    Ok(())
}

/// How a column leaves PG. Text and integers only: nothing is rounded on the way.
fn expr(name: &str, kind: Kind) -> String {
    match kind {
        Kind::Text | Kind::Json => format!("i.{name}::text"),
        Kind::Real => format!("i.{name}::float8"),
        Kind::Time => format!("(extract(epoch FROM i.{name}) * 1000000)::bigint"),
    }
}

/// Hash of one row as exported. The sum over a tenant's rows is compared before the drop.
fn row_hash() -> String {
    let all: Vec<String> = COLUMNS.iter().map(|c| expr(c.name, c.kind)).collect();
    format!("hashtextextended(ROW({})::text, 0)", all.join(", "))
}

fn page_sql(partition: &str) -> String {
    let cols: Vec<String> = COLUMNS.iter().map(|c| format!("{} AS {}", expr(c.name, c.kind), c.name)).collect();
    // `ORDER BY i.id`: the bare name would mean the text column of the result.
    format!(
        "SELECT {}, {} AS row_hash, i.metadata #>> '{{content_ref,key}}' AS file FROM \"{SCHEMA}\".\"{partition}\" i \
         WHERE i.tenant_id = $1::uuid \
         AND (i.id, i.created_at) > ($2::uuid, timestamptz 'epoch' + $3::bigint * interval '1 microsecond') \
         ORDER BY i.id, i.created_at LIMIT {PAGE_ROWS}",
        cols.join(", "),
        row_hash(),
    )
}

/// A column this code does not know would be lost with the partition.
fn check_columns<C: PgClient>(c: &mut C, part: &Partition) -> Result<(), StoreError> {
    let rows = c.query(
        "SELECT attname::text AS name FROM pg_attribute \
         WHERE attrelid::bigint = $1::bigint AND attnum > 0 AND NOT attisdropped AND attgenerated = ''",
        &[json!(part.oid)],
    )?;
    let have: BTreeSet<&str> = rows.iter().map(|r| str_of(r, "name")).collect();
    if have != COLUMNS.iter().map(|c| c.name).collect() {
        return Err(err("table_columns_changed"));
    }
    Ok(())
}

#[derive(Default)]
struct Exported {
    rows: i64,
    hash: i128,
    /// Object key and the ETag it was verified with.
    files: Vec<(String, String)>,
}
impl Exported {
    fn keys(&self) -> Value {
        json!(self.files.iter().map(|(k, _)| k).collect::<Vec<_>>())
    }
}

fn export_tenant<C: PgClient, S: ArchiveStore>(
    pg: &mut C,
    s3: &S,
    part: &Partition,
    tenant: &str,
) -> Result<Exported, StoreError> {
    let (sql, mut out) = (page_sql(&part.name), Exported::default());
    let mut after = (json!("00000000-0000-0000-0000-000000000000"), json!(0));
    loop {
        let key = new_key(tenant, &part.name);
        with_tenant_tx(pg, tenant, |c| reserve(c, tenant, &key, &part.name))?;
        let (files, more) = with_tenant_tx(pg, tenant, |c| {
            if !hold(c, &key, "writing")? {
                return Err(err("archive_file_discarded"));
            }
            let (mut rows, mut files, mut bytes, mut more) = (Vec::<Row>::new(), BTreeSet::new(), 0, true);
            while more && rows.len() < PART_ROWS && bytes < PART_BYTES {
                let page = c.query(&sql, &[json!(tenant), after.0.clone(), after.1.clone()])?;
                more = page.len() == PAGE_ROWS;
                for r in &page {
                    out.hash += i128::from(int_of(r, "row_hash")?);
                    files.extend(r.get("file").and_then(Value::as_str).map(str::to_string));
                    bytes += str_of(r, "content").len() + str_of(r, "metadata").len();
                    rows.push(COLUMNS.iter().map(|c| r.get(c.name).cloned().unwrap_or(Value::Null)).collect());
                }
                if let Some(last) = page.last() {
                    after = (last["id"].clone(), last["created_at"].clone());
                }
            }
            if rows.is_empty() {
                // Exactly at a page end, or erased since the tenant was listed.
                c.query("DELETE FROM memory_archive_files WHERE object_key = $1", &[json!(key)])?;
                return Ok((None, false));
            }
            let etag = write_file(c, s3, &key, &rows)?;
            out.rows += rows.len() as i64;
            Ok((Some((files, etag)), more))
        })?;
        if let Some((files, etag)) = files {
            let files: Vec<String> = files.into_iter().collect();
            for some in files.chunks(REF_BATCH) {
                with_tenant_tx(pg, tenant, |c| {
                    if !hold(c, &key, "writing")? {
                        return Err(err("archive_file_discarded"));
                    }
                    // Refused by the guard trigger when the file is already being deleted.
                    c.query(
                        "INSERT INTO memory_content_refs (tenant_id, object_key, ref_kind, ref_id) \
                         SELECT $1::uuid, k, 'archive', $2 FROM jsonb_array_elements_text($3::jsonb) k",
                        &[json!(tenant), json!(key), json!(some)],
                    )
                })?;
            }
            out.files.push((key, etag));
        }
        if !more {
            return Ok(out);
        }
    }
}

/// The point of no return. Blocks writes to this month while comparing; readers only while dropping.
fn finish_partition<C: PgClient, S: ObjectStore>(
    pg: &mut C,
    s3: &S,
    part: &Partition,
    exported: &BTreeMap<String, Exported>,
    run_id: Option<&str>,
) -> Result<usize, StoreError> {
    let leaf = format!("\"{SCHEMA}\".\"{}\"", part.name);
    pg.query("BEGIN", &[])?;
    let out = (|| {
        pg.query(LOCK_TIMEOUT_SQL, &[])?;
        pg.query(&format!("LOCK TABLE ONLY {leaf} IN SHARE MODE"), &[])?;
        // The name may have been given to another table since it was listed.
        let now = pg.query(LIST_PARTITIONS_SQL, &[json!(part.oid)])?;
        match now.as_slice() {
            [row] if parse_partition(row).as_ref() == Ok(part) && row["rls"] == false => {}
            _ => return Err(err("partition_changed_since_listing")),
        }
        check_columns(pg, part)?;
        let rows = pg.query(
            &format!("SELECT i.tenant_id::text AS tenant, count(*) AS n, sum({})::text AS hash FROM {leaf} i GROUP BY 1", row_hash()),
            &[],
        )?;
        let mut there = BTreeMap::new();
        for r in &rows {
            there.insert(str_of(r, "tenant").to_string(), (int_of(r, "n")?, str_of(r, "hash").to_string()));
        }
        let ours = exported.iter().filter(|(_, e)| e.rows > 0).map(|(t, e)| (t.clone(), (e.rows, e.hash.to_string())));
        if there != ours.collect() {
            return Err(err("partition_rows_changed_during_archive"));
        }
        let mut embeddings = 0;
        for (tenant, e) in exported.iter().filter(|(_, e)| e.rows > 0) {
            pg.query(aura_tenant_tx::SET_TENANT_GUC_SQL, &[json!(tenant)])?;
            let done = pg.query(
                "UPDATE memory_archive_files SET state = 'archived', archived_at = now() \
                 WHERE state = 'writing' AND object_key IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING row_count",
                &[e.keys()],
            )?;
            let rows: i64 = done.iter().map(|r| int_of(r, "row_count")).sum::<Result<_, _>>()?;
            if done.len() != e.files.len() || rows != e.rows {
                return Err(err("archive_file_discarded"));
            }
            let refs = pg.query(
                &format!(
                    "SELECT (SELECT count(DISTINCT i.metadata #>> '{{content_ref,key}}') FROM {leaf} i WHERE i.tenant_id = $1::uuid) AS used, \
                     (SELECT count(DISTINCT object_key) FROM memory_content_refs WHERE ref_kind = 'archive' \
                      AND ref_id IN (SELECT jsonb_array_elements_text($2::jsonb))) AS kept"
                ),
                &[json!(tenant), e.keys()],
            )?;
            let refs = refs.first().ok_or_else(|| err("content_refs_missing"))?;
            if int_of(refs, "used")? != int_of(refs, "kept")? {
                return Err(err("content_refs_missing"));
            }
            // Vectors of rows that are no longer searched; they can be computed again from the file.
            embeddings += pg
                .query(
                    &format!(
                        "DELETE FROM memory_embeddings v WHERE v.item_id IN (SELECT i.id FROM {leaf} i WHERE i.tenant_id = $1::uuid) \
                         AND NOT EXISTS (SELECT 1 FROM memory_items m WHERE m.id = v.item_id AND m.tableoid::bigint <> $2::bigint) \
                         RETURNING 1 AS n"
                    ),
                    &[json!(tenant), json!(part.oid)],
                )?
                .len();
        }
        if let Some(id) = run_id {
            let rows: i64 = exported.values().map(|e| e.rows).sum();
            job_runs::log_drop(pg, id, json!({"name": part.name, "rows": rows}))?;
        }
        // Last: S3 is not part of the transaction, so the time between this and the commit must be short.
        // Not under the next lock, which blocks everybody's recall.
        for e in exported.values() {
            check_stored(s3, &e.files)?;
        }
        pg.query(&format!("LOCK TABLE ONLY \"{SCHEMA}\".\"{PARENT}\" IN ACCESS EXCLUSIVE MODE"), &[])?;
        // No CASCADE: an unexpected dependent object must fail loudly.
        pg.query(&format!("DROP TABLE {leaf} RESTRICT"), &[])?;
        pg.query("COMMIT", &[])?;
        Ok(embeddings)
    })();
    if out.is_err() {
        let _ = pg.query("ROLLBACK", &[]);
    }
    out
}

fn tenants_of<C: PgClient>(pg: &mut C, part: &Partition) -> Result<Vec<(String, i64)>, StoreError> {
    let sql = format!("SELECT tenant_id::text AS tenant, count(*) AS n FROM \"{SCHEMA}\".\"{}\" GROUP BY 1 ORDER BY 1", part.name);
    pg.query(&sql, &[])?.iter().map(|r| Ok((str_of(r, "tenant").to_string(), int_of(r, "n")?))).collect()
}

fn archive_partition<C: PgClient, S: ArchiveStore>(
    pg: &mut C,
    s3: &S,
    part: &Partition,
    run_id: Option<&str>,
) -> Result<Value, StoreError> {
    check_columns(pg, part)?;
    let tenants = tenants_of(pg, part)?;
    let result = (|| {
        let mut exported = BTreeMap::new();
        for (tenant, _) in &tenants {
            exported.insert(tenant.clone(), export_tenant(pg, s3, part, tenant)?);
        }
        let mut tries = 1;
        let embeddings = loop {
            match finish_partition(pg, s3, part, &exported, run_id) {
                // Exporting again costs far more than asking for the lock again.
                Err(e) if tries < FINAL_TRIES && ["lock timeout", "deadlock"].iter().any(|w| e.to_string().contains(w)) => {
                    tries += 1;
                    std::thread::sleep(Duration::from_secs(2));
                }
                r => break r?,
            }
        };
        Ok(json!({
            "name": part.name,
            "rows": exported.values().map(|e| e.rows).sum::<i64>(),
            "tenants": tenants.len(),
            "files": exported.values().map(|e| e.files.len()).sum::<usize>(),
            "embeddings_deleted": embeddings,
        }))
    })();
    if result.is_err() {
        // Best effort; the next run starts with the same cleanup.
        for (tenant, _) in &tenants {
            let _ = discard(pg, s3, tenant);
        }
    }
    result
}

/// One pass. A failed partition is recorded, keeps its rows, and does not stop the others.
pub fn run_archive<C: PgClient, S: ArchiveStore>(
    pg: &mut C,
    s3: &S,
    now: DateTime<Utc>,
    dry_run: bool,
    run_id: Option<&str>,
) -> Result<Report, StoreError> {
    let mut report = Report { dry_run, ..Report::default() };
    if !dry_run {
        for tenant in list_tenants(s3).map_err(err)? {
            if let Err(e) = discard(pg, s3, &tenant) {
                report.failed.push(json!({"name": "unfinished_files", "error": e.to_string()}));
            }
        }
    }
    let mut rows = pg.query(LIST_PARTITIONS_SQL, &[json!(0)])?;
    rows.retain(|r| r["parent"] == PARENT);
    if rows.is_empty() {
        // The ensure job always keeps future months: this is the wrong database, not "nothing to do".
        report.failed.push(json!({"name": PARENT, "error": "no_partitions_visible"}));
    }
    for row in rows {
        let part = match parse_partition(&row) {
            Ok(p) => p,
            Err(reason) => {
                report.skipped.push(json!({"name": row["name"], "reason": reason}));
                continue;
            }
        };
        if decide(ttl::Kind::Episodic, part.upper, now) != Action::NeedsArchive {
            report.kept.push(part.name);
            continue;
        }
        let result = if row["rls"] != false {
            Err(err("rows_hidden_by_rls"))
        } else if dry_run {
            tenants_of(pg, &part).map(|t| {
                json!({"name": part.name, "rows": t.iter().map(|(_, n)| n).sum::<i64>(), "tenants": t.len()})
            })
        } else {
            archive_partition(pg, s3, &part, run_id)
        };
        match result {
            Ok(v) if dry_run => report.would_archive.push(v),
            Ok(v) => report.archived.push(v),
            Err(e) => report.failed.push(json!({"name": part.name, "error": e.to_string()})),
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_are_unique_and_inside_the_tenant_archive() {
        let t = "0198c0de-0000-7000-8000-000000000001";
        let k = new_key(t, "memory_items_episodic_2024_11");
        assert!(k.starts_with(&format!("tenants/{t}/archive/episodic/2024/11/memory_items_episodic_2024_11-")), "{k}");
        assert_ne!(k, new_key(t, "memory_items_episodic_2024_11"));
    }

    /// The columns come from the DDL: adding one there must fail here first.
    #[test]
    fn every_stored_column_is_exported_and_hashed() {
        let ddl = include_str!("../../../deploy/sql/memory_items.sql");
        let body = ddl.split("CREATE TABLE IF NOT EXISTS memory_items (").nth(1).unwrap().split("PRIMARY KEY").next().unwrap();
        let names: Vec<&str> = body
            .lines()
            .filter(|l| l.starts_with("  ") && l.as_bytes().get(2).is_some_and(u8::is_ascii_lowercase))
            .map(|l| l.split_whitespace().next().unwrap())
            .filter(|n| *n != "content_tsv")
            .collect();
        assert_eq!(names, COLUMNS.iter().map(|c| c.name).collect::<Vec<_>>());
        assert!(names.iter().all(|n| row_hash().contains(&format!("i.{n}"))));
    }
}
