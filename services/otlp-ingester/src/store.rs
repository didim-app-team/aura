//! Phoenix schema writes (runtime `sqlx::query` + `PgPool` via Pooler).
//! One transaction per flush. Final state matches Phoenix 23.2.0 `insert_span` applied span by
//! span: every span's cumulative counts = sum of its own values over the stored subtree.

use crate::buffer::{Batch, Sink};
use crate::decode::SpanRow;
use chrono::{DateTime, Utc};
use sqlx::{PgPool, Postgres, Row, Transaction};
use std::collections::{BTreeMap, HashMap, HashSet};

/// Alembic head of the pinned Phoenix version (23.2.0). Bump together with the SQL below.
pub const PHOENIX_VERSION: &str = "23.2.0";
pub const EXPECTED_REVISION: &str = "0ac7174be711";
pub const RETENTION_DAYS: i64 = 5;
const DELETE_CHUNK: i64 = 1000;
const MAX_ANCESTOR_DEPTH: i32 = 64;

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("schema name must be [a-z_][a-z0-9_]*: {0}")]
    BadSchema(String),
    #[error("sql:{0}")]
    Sql(#[from] sqlx::Error),
}

pub fn valid_schema(name: &str) -> bool {
    let mut b = name.bytes();
    matches!(b.next(), Some(c) if c.is_ascii_lowercase() || c == b'_')
        && b.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        && name.len() <= 63
}

#[derive(Clone)]
pub struct PgStore {
    pool: PgPool,
    schema: String,
}

/// Rows of one flush after de-duplication, grouped the way the statements need them.
#[derive(Debug, Default, PartialEq)]
pub struct Plan {
    pub projects: Vec<String>,
    /// trace_id → (project, start, end, first session id)
    pub traces: BTreeMap<String, TracePlan>,
    pub spans: Vec<(String, SpanRow)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TracePlan {
    pub project: String,
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub session_id: Option<String>,
}

/// First occurrence of a span id wins; a trace belongs to the project of its first span.
pub fn plan(batches: Vec<Batch>) -> Plan {
    let mut out = Plan::default();
    let mut seen = HashSet::new();
    let mut projects = Vec::new();
    for b in batches {
        for s in b.spans {
            if !seen.insert(s.span_id.clone()) {
                continue;
            }
            if !projects.contains(&b.project) {
                projects.push(b.project.clone());
            }
            let t = out.traces.entry(s.trace_id.clone()).or_insert_with(|| TracePlan {
                project: b.project.clone(),
                start: s.start_time,
                end: s.end_time,
                session_id: None,
            });
            t.start = t.start.min(s.start_time);
            t.end = t.end.max(s.end_time);
            if t.session_id.is_none() {
                t.session_id = s.session_id.clone();
            }
            out.spans.push((b.project.clone(), s));
        }
    }
    out.spans.sort_by(|a, b| a.1.span_id.cmp(&b.1.span_id));
    out.projects = projects;
    out
}

fn clamp_i32(v: i64) -> i32 {
    v.clamp(0, i32::MAX as i64) as i32
}

struct TraceRow {
    id: i32,
    project_rowid: i32,
    session_rowid: Option<i32>,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
}

impl PgStore {
    pub fn new(pool: PgPool, schema: &str) -> Result<Self, StoreError> {
        if !valid_schema(schema) {
            return Err(StoreError::BadSchema(schema.into()));
        }
        Ok(Self { pool, schema: schema.into() })
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    fn q(&self, sql: &str) -> String {
        sql.replace("{s}", &self.schema)
    }

    /// `Ok(Some(rev))` = current Alembic revision, `Ok(None)` = Phoenix never migrated.
    pub async fn revision(&self) -> Result<Option<String>, StoreError> {
        let exists: Option<String> = sqlx::query_scalar("SELECT to_regclass($1)::text")
            .bind(format!("{}.alembic_version", self.schema))
            .fetch_one(&self.pool)
            .await?;
        if exists.is_none() {
            return Ok(None);
        }
        let rev = sqlx::query_scalar(&self.q("SELECT version_num FROM {s}.alembic_version LIMIT 1"))
            .fetch_optional(&self.pool)
            .await?;
        Ok(rev)
    }

    pub async fn schema_matches(&self) -> Result<bool, StoreError> {
        Ok(self.revision().await?.as_deref() == Some(EXPECTED_REVISION))
    }

    pub async fn write_plan(&self, plan: Plan) -> Result<u64, StoreError> {
        if plan.spans.is_empty() {
            return Ok(0);
        }
        let mut tx = self.pool.begin().await?;
        let projects = self.ensure_projects(&mut tx, &plan.projects).await?;
        let traces = self.upsert_traces(&mut tx, &plan, &projects).await?;
        let traces = self.attach_sessions(&mut tx, &plan, traces).await?;
        let inserted = self.insert_spans(&mut tx, &plan, &traces).await?;
        self.propagate(&mut tx, &inserted).await?;
        tx.commit().await?;
        Ok(inserted.len() as u64)
    }

    async fn ensure_projects(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        names: &[String],
    ) -> Result<HashMap<String, i32>, StoreError> {
        sqlx::query(&self.q(
            "INSERT INTO {s}.projects (name) SELECT unnest($1::text[]) \
             ON CONFLICT (name) WHERE deleted_at IS NULL DO NOTHING",
        ))
        .bind(names)
        .execute(&mut **tx)
        .await?;
        let rows = sqlx::query(&self.q(
            "SELECT id, name FROM {s}.projects WHERE deleted_at IS NULL AND name = ANY($1)",
        ))
        .bind(names)
        .fetch_all(&mut **tx)
        .await?;
        Ok(rows.iter().map(|r| (r.get::<String, _>("name"), r.get::<i32, _>("id"))).collect())
    }

    /// Existing traces keep their project (Phoenix: "the existing trace's memberships win").
    async fn upsert_traces(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        plan: &Plan,
        projects: &HashMap<String, i32>,
    ) -> Result<HashMap<String, TraceRow>, StoreError> {
        let mut ids = Vec::new();
        let mut proj = Vec::new();
        let mut starts = Vec::new();
        let mut ends = Vec::new();
        for (tid, t) in &plan.traces {
            let Some(pid) = projects.get(&t.project) else { continue };
            ids.push(tid.clone());
            proj.push(*pid);
            starts.push(t.start);
            ends.push(t.end);
        }
        let rows = sqlx::query(&self.q(
            "INSERT INTO {s}.traces AS t (trace_id, project_rowid, start_time, end_time, last_span_ingested_at) \
             SELECT u.trace_id, u.project_rowid, u.start_time, u.end_time, now() \
             FROM UNNEST($1::text[], $2::int[], $3::timestamptz[], $4::timestamptz[]) \
               AS u(trace_id, project_rowid, start_time, end_time) \
             ON CONFLICT (trace_id) DO UPDATE SET \
               start_time = LEAST(t.start_time, EXCLUDED.start_time), \
               end_time = GREATEST(t.end_time, EXCLUDED.end_time), \
               last_span_ingested_at = EXCLUDED.last_span_ingested_at \
             RETURNING t.id, t.trace_id, t.project_rowid, t.project_session_rowid, t.start_time, t.end_time, \
               (SELECT p.deleted_at IS NOT NULL FROM {s}.projects p WHERE p.id = t.project_rowid) AS gone",
        ))
        .bind(&ids)
        .bind(&proj)
        .bind(&starts)
        .bind(&ends)
        .fetch_all(&mut **tx)
        .await?;
        Ok(rows
            .iter()
            .filter(|r| !r.get::<Option<bool>, _>("gone").unwrap_or(false))
            .map(|r| {
                (
                    r.get::<String, _>("trace_id"),
                    TraceRow {
                        id: r.get("id"),
                        project_rowid: r.get("project_rowid"),
                        session_rowid: r.get("project_session_rowid"),
                        start: r.get("start_time"),
                        end: r.get("end_time"),
                    },
                )
            })
            .collect())
    }

    /// Sessionless traces join the session of their first span with `session.id`; an attached
    /// session is never replaced. Sessions then grow to cover their traces.
    async fn attach_sessions(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        plan: &Plan,
        mut traces: HashMap<String, TraceRow>,
    ) -> Result<HashMap<String, TraceRow>, StoreError> {
        let mut sessions: BTreeMap<String, (i32, DateTime<Utc>, DateTime<Utc>)> = BTreeMap::new();
        for (tid, t) in &plan.traces {
            let (Some(sid), Some(row)) = (&t.session_id, traces.get(tid)) else { continue };
            if row.session_rowid.is_some() {
                continue;
            }
            let e = sessions.entry(sid.clone()).or_insert((row.project_rowid, row.start, row.end));
            e.1 = e.1.min(row.start);
            e.2 = e.2.max(row.end);
        }
        if !sessions.is_empty() {
            let sids: Vec<String> = sessions.keys().cloned().collect();
            let pids: Vec<i32> = sessions.values().map(|v| v.0).collect();
            let starts: Vec<DateTime<Utc>> = sessions.values().map(|v| v.1).collect();
            let ends: Vec<DateTime<Utc>> = sessions.values().map(|v| v.2).collect();
            let rows = sqlx::query(&self.q(
                "INSERT INTO {s}.project_sessions AS ps (session_id, project_id, start_time, end_time, last_span_ingested_at) \
                 SELECT u.sid, u.pid, u.st, u.et, now() \
                 FROM UNNEST($1::text[], $2::int[], $3::timestamptz[], $4::timestamptz[]) AS u(sid, pid, st, et) \
                 ON CONFLICT (session_id) DO UPDATE SET last_span_ingested_at = EXCLUDED.last_span_ingested_at \
                 RETURNING ps.id, ps.session_id",
            ))
            .bind(&sids)
            .bind(&pids)
            .bind(&starts)
            .bind(&ends)
            .fetch_all(&mut **tx)
            .await?;
            let by_sid: HashMap<String, i32> =
                rows.iter().map(|r| (r.get::<String, _>("session_id"), r.get::<i32, _>("id"))).collect();
            let mut t_ids = Vec::new();
            let mut s_ids = Vec::new();
            for (tid, t) in &plan.traces {
                let (Some(sid), Some(row)) = (&t.session_id, traces.get(tid)) else { continue };
                if row.session_rowid.is_none() {
                    if let Some(id) = by_sid.get(sid) {
                        t_ids.push(row.id);
                        s_ids.push(*id);
                    }
                }
            }
            let rows = sqlx::query(&self.q(
                "UPDATE {s}.traces t SET project_session_rowid = COALESCE(t.project_session_rowid, u.sid) \
                 FROM UNNEST($1::int[], $2::int[]) AS u(id, sid) WHERE t.id = u.id \
                 RETURNING t.trace_id, t.project_session_rowid",
            ))
            .bind(&t_ids)
            .bind(&s_ids)
            .fetch_all(&mut **tx)
            .await?;
            for r in rows {
                if let Some(t) = traces.get_mut(&r.get::<String, _>("trace_id")) {
                    t.session_rowid = r.get("project_session_rowid");
                }
            }
        }
        let ids: Vec<i32> = traces.values().filter(|t| t.session_rowid.is_some()).map(|t| t.id).collect();
        if !ids.is_empty() {
            sqlx::query(&self.q(
                "UPDATE {s}.project_sessions ps SET \
                   start_time = LEAST(ps.start_time, a.st), end_time = GREATEST(ps.end_time, a.et), \
                   last_span_ingested_at = now() \
                 FROM (SELECT project_session_rowid AS sid, min(start_time) AS st, max(end_time) AS et \
                       FROM {s}.traces WHERE id = ANY($1) AND project_session_rowid IS NOT NULL GROUP BY 1) a \
                 WHERE ps.id = a.sid",
            ))
            .bind(&ids)
            .execute(&mut **tx)
            .await?;
        }
        Ok(traces)
    }

    /// Insert with own values + already stored direct children; returns inserted row ids.
    async fn insert_spans(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        plan: &Plan,
        traces: &HashMap<String, TraceRow>,
    ) -> Result<Vec<i32>, StoreError> {
        let spans: Vec<(i32, &SpanRow)> = plan
            .spans
            .iter()
            .filter_map(|(_, s)| traces.get(&s.trace_id).map(|t| (t.id, s)))
            .collect();
        if spans.is_empty() {
            return Ok(vec![]);
        }
        let trace_rowids: Vec<i32> = spans.iter().map(|(t, _)| *t).collect();
        let span_ids: Vec<String> = spans.iter().map(|(_, s)| s.span_id.clone()).collect();
        let kids = sqlx::query(&self.q(
            "SELECT u.trace_rowid, u.span_id, sum(c.cumulative_error_count)::int8 AS e, \
               sum(c.cumulative_llm_token_count_prompt)::int8 AS p, \
               sum(c.cumulative_llm_token_count_completion)::int8 AS c \
             FROM UNNEST($1::int[], $2::text[]) AS u(trace_rowid, span_id) \
             JOIN {s}.spans c ON c.trace_rowid = u.trace_rowid AND c.parent_id = u.span_id \
             GROUP BY 1, 2",
        ))
        .bind(&trace_rowids)
        .bind(&span_ids)
        .fetch_all(&mut **tx)
        .await?;
        let kids: HashMap<(i32, String), (i64, i64, i64)> = kids
            .iter()
            .map(|r| {
                (
                    (r.get("trace_rowid"), r.get("span_id")),
                    (
                        r.get::<Option<i64>, _>("e").unwrap_or(0),
                        r.get::<Option<i64>, _>("p").unwrap_or(0),
                        r.get::<Option<i64>, _>("c").unwrap_or(0),
                    ),
                )
            })
            .collect();

        let n = spans.len();
        let mut parent = Vec::with_capacity(n);
        let mut name = Vec::with_capacity(n);
        let mut kind = Vec::with_capacity(n);
        let mut st = Vec::with_capacity(n);
        let mut et = Vec::with_capacity(n);
        let mut attrs = Vec::with_capacity(n);
        let mut events = Vec::with_capacity(n);
        let mut status = Vec::with_capacity(n);
        let mut message = Vec::with_capacity(n);
        let (mut ce, mut cp, mut cc) = (Vec::with_capacity(n), Vec::with_capacity(n), Vec::with_capacity(n));
        let (mut lp, mut lc) = (Vec::with_capacity(n), Vec::with_capacity(n));
        for (trow, s) in &spans {
            let (ke, kp, kc) = kids.get(&(*trow, s.span_id.clone())).copied().unwrap_or_default();
            parent.push(s.parent_id.clone());
            name.push(s.name.clone());
            kind.push(s.span_kind.clone());
            st.push(s.start_time);
            et.push(s.end_time);
            attrs.push(s.attributes.to_string());
            events.push(s.events.to_string());
            status.push(s.status_code.to_string());
            message.push(s.status_message.clone());
            ce.push(clamp_i32(i64::from(s.is_error()) + ke));
            cp.push(clamp_i32(i64::from(s.llm_token_count_prompt.unwrap_or(0)) + kp));
            cc.push(clamp_i32(i64::from(s.llm_token_count_completion.unwrap_or(0)) + kc));
            lp.push(s.llm_token_count_prompt);
            lc.push(s.llm_token_count_completion);
        }
        let ids: Vec<i32> = sqlx::query_scalar(&self.q(
            "INSERT INTO {s}.spans (span_id, trace_rowid, parent_id, name, span_kind, start_time, end_time, \
               attributes, events, status_code, status_message, cumulative_error_count, \
               cumulative_llm_token_count_prompt, cumulative_llm_token_count_completion, \
               llm_token_count_prompt, llm_token_count_completion) \
             SELECT u.span_id, u.trace_rowid, u.parent_id, u.name, u.kind, u.st, u.et, u.attrs::jsonb, \
               u.events::jsonb, u.status, u.message, u.ce, u.cp, u.cc, u.lp, u.lc \
             FROM UNNEST($1::text[], $2::int[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], \
               $7::timestamptz[], $8::text[], $9::text[], $10::text[], $11::text[], $12::int[], $13::int[], \
               $14::int[], $15::int[], $16::int[]) \
               AS u(span_id, trace_rowid, parent_id, name, kind, st, et, attrs, events, status, message, \
                    ce, cp, cc, lp, lc) \
             ON CONFLICT (span_id) DO NOTHING RETURNING id",
        ))
        .bind(&span_ids)
        .bind(&trace_rowids)
        .bind(&parent)
        .bind(&name)
        .bind(&kind)
        .bind(&st)
        .bind(&et)
        .bind(&attrs)
        .bind(&events)
        .bind(&status)
        .bind(&message)
        .bind(&ce)
        .bind(&cp)
        .bind(&cc)
        .bind(&lp)
        .bind(&lc)
        .fetch_all(&mut **tx)
        .await?;
        Ok(ids)
    }

    /// Each inserted span adds its initial cumulative values to every stored ancestor.
    /// Depth-capped so a parent cycle in bad input cannot recurse forever.
    async fn propagate(&self, tx: &mut Transaction<'_, Postgres>, inserted: &[i32]) -> Result<(), StoreError> {
        if inserted.is_empty() {
            return Ok(());
        }
        sqlx::query(&self.q(
            "WITH RECURSIVE src AS ( \
               SELECT parent_id, trace_rowid, cumulative_error_count AS e, \
                 cumulative_llm_token_count_prompt AS p, cumulative_llm_token_count_completion AS c \
               FROM {s}.spans WHERE id = ANY($1) AND parent_id IS NOT NULL \
                 AND (cumulative_error_count <> 0 OR cumulative_llm_token_count_prompt <> 0 \
                      OR cumulative_llm_token_count_completion <> 0)), \
             up AS ( \
               SELECT a.id, a.parent_id, a.trace_rowid, src.e, src.p, src.c, 1 AS depth \
               FROM src JOIN {s}.spans a ON a.trace_rowid = src.trace_rowid AND a.span_id = src.parent_id \
               UNION ALL \
               SELECT a.id, a.parent_id, a.trace_rowid, up.e, up.p, up.c, up.depth + 1 \
               FROM up JOIN {s}.spans a ON a.trace_rowid = up.trace_rowid AND a.span_id = up.parent_id \
               WHERE up.depth < $2) \
             UPDATE {s}.spans t SET \
               cumulative_error_count = t.cumulative_error_count + a.e, \
               cumulative_llm_token_count_prompt = t.cumulative_llm_token_count_prompt + a.p, \
               cumulative_llm_token_count_completion = t.cumulative_llm_token_count_completion + a.c \
             FROM (SELECT id, sum(e)::int AS e, sum(p)::int AS p, sum(c)::int AS c FROM up GROUP BY id) a \
             WHERE t.id = a.id",
        ))
        .bind(inserted)
        .bind(MAX_ANCESTOR_DEPTH)
        .execute(&mut **tx)
        .await?;
        Ok(())
    }

    /// Deletes traces that started before `cutoff` in chunks (spans etc. cascade), then sessions
    /// left without traces. Returns deleted trace count.
    pub async fn delete_older_than(&self, cutoff: DateTime<Utc>) -> Result<u64, StoreError> {
        let mut total = 0;
        loop {
            let n = sqlx::query(&self.q(
                "DELETE FROM {s}.traces WHERE id IN \
                 (SELECT id FROM {s}.traces WHERE start_time < $1 ORDER BY id LIMIT $2)",
            ))
            .bind(cutoff)
            .bind(DELETE_CHUNK)
            .execute(&self.pool)
            .await?
            .rows_affected();
            total += n;
            if n < DELETE_CHUNK as u64 {
                break;
            }
        }
        sqlx::query(&self.q(
            "DELETE FROM {s}.project_sessions ps WHERE ps.end_time < $1 \
             AND NOT EXISTS (SELECT 1 FROM {s}.traces t WHERE t.project_session_rowid = ps.id)",
        ))
        .bind(cutoff)
        .execute(&self.pool)
        .await?;
        Ok(total)
    }
}

impl Sink for PgStore {
    async fn write(&mut self, batches: Vec<Batch>) -> Result<(), String> {
        self.write_plan(plan(batches)).await.map(|_| ()).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests;
