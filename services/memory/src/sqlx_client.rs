//! Live sqlx Pooler client implementing [`crate::store::PgClient`].
//! Lab without password uses [`crate::store::RecordingClient`] instead.

use crate::pg_dsn::{database_url, pooler_dsn_from_env, DsnError};
use crate::store::{PgClient, RecordingClient, StoreError};
use serde_json::{json, Map, Value};
use sqlx::postgres::{PgPool, PgRow, Postgres};
use sqlx::{Column, Row, TypeInfo, ValueRef};
use std::future::Future;

/// sqlx-backed PgClient. Holds an optional in-flight connection for BEGIN…COMMIT.
pub struct SqlxClient {
    pool: PgPool,
    conn: Option<sqlx::pool::PoolConnection<Postgres>>,
}

impl SqlxClient {
    pub async fn connect(database_url: &str) -> Result<Self, StoreError> {
        let pool = PgPool::connect(database_url)
            .await
            .map_err(|e| StoreError::QueryFailed(e.to_string()))?;
        Ok(Self { pool, conn: None })
    }

    pub fn connect_blocking(database_url: &str) -> Result<Self, StoreError> {
        rt_block_on(Self::connect(database_url))
    }

    pub fn from_pool(pool: PgPool) -> Self {
        Self { pool, conn: None }
    }

    pub fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub fn into_pool(self) -> PgPool {
        self.pool
    }
}

fn rt_block_on<T>(fut: impl Future<Output = T>) -> T {
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => tokio::task::block_in_place(|| handle.block_on(fut)),
        // Sync CronJob bins (`aura-memory-consolidate` etc.) call query() many times.
        // A per-call Runtime is dropped after each block_on and kills PoolConnection
        // ("Tokio 1.x context was found, but it is being shutdown"). Keep one process-lifetime RT.
        Err(_) => {
            use std::sync::OnceLock;
            static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
            let rt = RT.get_or_init(|| {
                tokio::runtime::Builder::new_multi_thread()
                    .enable_all()
                    .build()
                    .expect("tokio runtime")
            });
            rt.block_on(fut)
        }
    }
}

/// SQLSTATE 22 (bad value) and 23 (constraint) say no to the data. Everything else, a unique value that
/// another transaction took first included, may go well the next time.
fn pg_error(e: sqlx::Error) -> StoreError {
    let refused = e
        .as_database_error()
        .and_then(|d| d.code())
        .is_some_and(|c| (c.starts_with("22") || c.starts_with("23")) && c != "23505");
    if refused { StoreError::DataRejected(e.to_string()) } else { StoreError::QueryFailed(e.to_string()) }
}

fn bind_query<'q>(
    mut q: sqlx::query::Query<'q, Postgres, sqlx::postgres::PgArguments>,
    params: &'q [Value],
) -> sqlx::query::Query<'q, Postgres, sqlx::postgres::PgArguments> {
    for v in params {
        q = match v {
            Value::Null => q.bind(Option::<String>::None),
            Value::Bool(b) => q.bind(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    q.bind(i)
                } else if let Some(u) = n.as_u64() {
                    q.bind(u as i64)
                } else if let Some(f) = n.as_f64() {
                    q.bind(f)
                } else {
                    q.bind(n.to_string())
                }
            }
            Value::String(s) => q.bind(s.as_str()),
            other => q.bind(sqlx::types::Json(other.clone())),
        };
    }
    q
}

fn row_to_json(row: &PgRow) -> Result<Value, StoreError> {
    let mut map = Map::new();
    for col in row.columns() {
        let name = col.name().to_string();
        let raw = row.try_get_raw(col.ordinal()).map_err(|e| {
            StoreError::QueryFailed(format!("column {name}: {e}"))
        })?;
        if raw.is_null() {
            map.insert(name, Value::Null);
            continue;
        }
        let type_info = raw.type_info();
        let type_name = type_info.name();
        let val = match type_name {
            "BOOL" => Value::Bool(
                row.try_get::<bool, _>(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?,
            ),
            "INT2" | "INT4" => Value::Number(
                row.try_get::<i32, _>(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?
                    .into(),
            ),
            "INT8" => Value::Number(
                row.try_get::<i64, _>(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?
                    .into(),
            ),
            "FLOAT4" | "FLOAT8" | "NUMERIC" => {
                let f: f64 = row
                    .try_get(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?;
                json!(f)
            }
            "JSON" | "JSONB" => {
                let j: sqlx::types::Json<Value> = row
                    .try_get(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?;
                j.0
            }
            "UUID" => {
                let u: uuid::Uuid = row
                    .try_get(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?;
                Value::String(u.to_string())
            }
            "TIMESTAMPTZ" | "TIMESTAMP" => {
                let t: chrono::DateTime<chrono::Utc> = row
                    .try_get(col.ordinal())
                    .map_err(|e| StoreError::QueryFailed(e.to_string()))?;
                Value::String(t.to_rfc3339())
            }
            _ => {
                // text / varchar / unknown → try string, else debug
                if let Ok(s) = row.try_get::<String, _>(col.ordinal()) {
                    Value::String(s)
                } else if let Ok(b) = row.try_get::<bool, _>(col.ordinal()) {
                    Value::Bool(b)
                } else {
                    Value::Null
                }
            }
        };
        map.insert(name, val);
    }
    Ok(Value::Object(map))
}

impl PgClient for SqlxClient {
    fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, StoreError> {
        rt_block_on(async {
            let trimmed = sql.trim();
            if trimmed.eq_ignore_ascii_case("BEGIN") {
                if self.conn.is_some() {
                    return Err(StoreError::QueryFailed("nested BEGIN".into()));
                }
                let mut conn = self
                    .pool
                    .acquire()
                    .await
                    .map_err(pg_error)?;
                sqlx::query("BEGIN")
                    .execute(&mut *conn)
                    .await
                    .map_err(pg_error)?;
                self.conn = Some(conn);
                return Ok(vec![]);
            }
            if trimmed.eq_ignore_ascii_case("COMMIT") || trimmed.eq_ignore_ascii_case("ROLLBACK") {
                let mut conn = self
                    .conn
                    .take()
                    .ok_or_else(|| StoreError::QueryFailed(format!("{trimmed} without BEGIN")))?;
                sqlx::query(trimmed)
                    .execute(&mut *conn)
                    .await
                    .map_err(pg_error)?;
                return Ok(vec![]);
            }

            let q = bind_query(sqlx::query(sql), params);
            if let Some(conn) = self.conn.as_mut() {
                let rows = q
                    .fetch_all(&mut **conn)
                    .await
                    .map_err(pg_error)?;
                rows.iter().map(row_to_json).collect()
            } else {
                let rows = q
                    .fetch_all(&self.pool)
                    .await
                    .map_err(pg_error)?;
                rows.iter().map(row_to_json).collect()
            }
        })
    }
}

/// Lab RecordingClient or live SqlxClient (password present).
pub enum OpenClient {
    Lab(RecordingClient),
    Live(SqlxClient),
}

impl std::fmt::Debug for OpenClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Lab(_) => write!(f, "OpenClient::Lab"),
            Self::Live(_) => write!(f, "OpenClient::Live"),
        }
    }
}

impl PgClient for OpenClient {
    fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, StoreError> {
        match self {
            Self::Lab(c) => c.query(sql, params),
            Self::Live(c) => c.query(sql, params),
        }
    }
}

/// Open live sqlx client when Pooler password is set; else lab RecordingClient.
pub fn open_pg_client() -> Result<OpenClient, StoreError> {
    match pooler_dsn_from_env() {
        Ok(None) => Ok(OpenClient::Lab(RecordingClient::default())),
        Ok(Some(dsn)) => {
            let url = database_url(&dsn);
            let client = SqlxClient::connect_blocking(&url)?;
            Ok(OpenClient::Live(client))
        }
        Err(DsnError::HostNotPooler(h)) => Err(StoreError::QueryFailed(format!(
            "AURA_DATABASE_HOST must be aura-pg-pooler (got {h})"
        ))),
        Err(e) => Err(StoreError::QueryFailed(e.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pg_dsn::host_is_pooler;
    use crate::test_env_lock;

    #[test]
    fn open_without_password_is_recording() {
        let _g = test_env_lock::lock();
        test_env_lock::clear_database_env();
        let mut client = open_pg_client().expect("lab");
        // RecordingClient answers BEGIN with empty ok
        let rows = client.query("BEGIN", &[]).unwrap();
        assert!(rows.is_empty());
        let _ = client.query("ROLLBACK", &[]);
    }

    #[test]
    fn sqlx_client_type_and_pooler_guard_documented() {
        assert!(host_is_pooler("aura-pg-pooler.aura.svc.cluster.local"));
        assert!(!host_is_pooler("aura-pg-rw.aura.svc.cluster.local"));
        // Type existence / PgClient wire — connect needs live DSN (CI static only).
        let _ = std::any::type_name::<SqlxClient>();
        let _ = std::any::type_name::<PgPool>();
    }

    #[test]
    fn open_rejects_non_pooler_when_password_set() {
        let _g = test_env_lock::lock();
        test_env_lock::clear_database_env();
        std::env::set_var("AURA_DATABASE_PASSWORD", "x");
        std::env::set_var("AURA_DATABASE_HOST", "aura-pg-rw.aura.svc");
        let err = open_pg_client().unwrap_err();
        assert!(matches!(err, StoreError::QueryFailed(_)));
        assert!(err.to_string().contains("aura-pg-pooler") || err.to_string().contains("query_failed"));
        test_env_lock::clear_database_env();
    }
}
