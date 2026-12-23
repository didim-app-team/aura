//! Job history + event outbox (`job_runs` · deploy/docs/memory-batch-cronjobs.md).
//! The run is recorded before any work, and the result is stored together with its event, so a
//! publish failure delays the event instead of losing it. No personal data goes in here.

use crate::batch_event::Publisher;
use crate::store::{PgClient, StoreError};
use serde_json::{json, Value};

const KEEP: &str = "12 months";

pub const START_SQL: &str = "\
INSERT INTO job_runs (job, state, started_at) VALUES ($1, 'running', now()) RETURNING run_id::text AS run_id";

/// CronJobs run one at a time (`Forbid`, deadline 10 min): an older `running` row is a dead run.
pub const ABANDON_SQL: &str = "\
UPDATE job_runs SET state = 'failed', finished_at = now(), \
report = report || '{\"error\": \"interrupted\"}', event_subject = $2, \
event_body = jsonb_build_object('type', regexp_replace($2, '^aura\\.events\\.', ''), 'run_id', run_id, \
  'payload', report || '{\"error\": \"interrupted\"}') \
WHERE job = $1 AND state = 'running' AND started_at < now() - interval '1 hour'";

pub const FINISH_SQL: &str = "\
UPDATE job_runs SET state = $2, finished_at = now(), report = report || $3::jsonb, \
event_subject = $4, event_body = $5::jsonb, lease_until = NULL \
WHERE run_id = $1::uuid AND state = 'running' RETURNING run_id";

/// Called inside the transaction that drops the table: no drop without a record, and vice versa.
pub const LOG_DROP_SQL: &str = "\
UPDATE job_runs SET report = jsonb_set(report, '{dropped_log}', \
  COALESCE(report -> 'dropped_log', '[]'::jsonb) || $2::jsonb) \
WHERE run_id = $1::uuid AND state = 'running' RETURNING run_id";

pub const UNPUBLISHED_SQL: &str = "\
SELECT run_id::text AS run_id, event_subject, event_body FROM job_runs \
WHERE event_subject IS NOT NULL AND published_at IS NULL ORDER BY finished_at LIMIT 100";

pub fn start<C: PgClient>(pg: &mut C, job: &str, error_event: &str) -> Result<String, StoreError> {
    pg.query(ABANDON_SQL, &[json!(job), json!(error_event)])?;
    pg.query(
        &format!("DELETE FROM job_runs WHERE finished_at < now() - interval '{KEEP}' AND (event_subject IS NULL OR published_at IS NOT NULL)"),
        &[],
    )?;
    pg.query(START_SQL, &[json!(job)])?
        .first()
        .and_then(|r| r.get("run_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| StoreError::QueryFailed("job_run_not_recorded".into()))
}

fn must_touch(rows: Vec<Value>) -> Result<(), StoreError> {
    match rows.len() {
        1 => Ok(()),
        _ => Err(StoreError::QueryFailed("job_run_missing".into())),
    }
}

pub fn finish<C: PgClient>(
    pg: &mut C,
    run_id: &str,
    ok: bool,
    report: &Value,
    subject: &str,
    body: &Value,
) -> Result<(), StoreError> {
    let state = if ok { "succeeded" } else { "failed" };
    must_touch(pg.query(
        FINISH_SQL,
        &[json!(run_id), json!(state), report.clone(), json!(subject), body.clone()],
    )?)
}

pub fn log_drop<C: PgClient>(pg: &mut C, run_id: &str, entry: Value) -> Result<(), StoreError> {
    must_touch(pg.query(LOG_DROP_SQL, &[json!(run_id), json!([entry])])?)
}

/// Send what is still unsent, oldest first; stops at the first failure and leaves the rest.
/// At-least-once: `Nats-Msg-Id` = run id, and consumers dedupe on `run_id` in the body.
pub fn publish_pending<C: PgClient, P: Publisher>(pg: &mut C, nats: &P) -> Result<usize, String> {
    let rows = pg.query(UNPUBLISHED_SQL, &[]).map_err(|e| e.to_string())?;
    for (sent, row) in rows.iter().enumerate() {
        let text = |k: &str| row.get(k).and_then(Value::as_str).unwrap_or("");
        nats.publish(text("event_subject"), text("run_id"), &row["event_body"].to_string())
            .map_err(|e| format!("{e} (sent {sent} of {})", rows.len()))?;
        pg.query(
            "UPDATE job_runs SET published_at = now() WHERE run_id = $1::uuid",
            &[json!(text("run_id"))],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(rows.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Pg {
        unsent: Vec<Value>,
        published: Vec<String>,
        lost_row: bool,
    }
    impl PgClient for Pg {
        fn query(&mut self, sql: &str, p: &[Value]) -> Result<Vec<Value>, StoreError> {
            Ok(match sql {
                START_SQL => vec![json!({"run_id": "r1"})],
                UNPUBLISHED_SQL => self.unsent.clone(),
                FINISH_SQL | LOG_DROP_SQL if !self.lost_row => vec![json!({"run_id": "r1"})],
                s if s.contains("published_at = now()") => {
                    self.published.push(p[0].as_str().unwrap().into());
                    vec![]
                }
                _ => vec![],
            })
        }
    }
    struct Nats(RefCell<Vec<String>>, &'static str);
    impl Publisher for Nats {
        fn publish(&self, subject: &str, id: &str, body: &str) -> Result<(), String> {
            if id == self.1 {
                return Err("down".into());
            }
            self.0.borrow_mut().push(format!("{subject} {id} {body}"));
            Ok(())
        }
    }
    fn unsent(id: &str) -> Value {
        json!({"run_id": id, "event_subject": "s", "event_body": {"run_id": id}})
    }

    #[test]
    fn unsent_events_go_out_in_order_and_failures_stay_unsent() {
        let mut pg = Pg { unsent: vec![unsent("a"), unsent("b"), unsent("c")], ..Pg::default() };
        let e = publish_pending(&mut pg, &Nats(RefCell::default(), "b")).unwrap_err();
        assert!(e.contains("sent 1 of 3"));
        assert_eq!(pg.published, vec!["a"]);
        let nats = Nats(RefCell::default(), "");
        assert_eq!(publish_pending(&mut pg, &nats), Ok(3));
        assert_eq!(nats.0.borrow()[0], r#"s a {"run_id":"a"}"#);
    }

    #[test]
    fn a_result_that_was_not_stored_is_an_error() {
        let mut pg = Pg::default();
        assert_eq!(start(&mut pg, "j", "e").unwrap(), "r1");
        assert!(finish(&mut pg, "r1", true, &json!({}), "s", &json!({})).is_ok());
        pg.lost_row = true;
        assert!(finish(&mut pg, "r1", true, &json!({}), "s", &json!({})).is_err());
        assert!(log_drop(&mut pg, "r1", json!({})).is_err());
    }
}
