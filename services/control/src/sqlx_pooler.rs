//! Live sqlx Pooler path for `aura.rpc.control.resolve`.
//! Transaction-local GUC (Node `withTenantTx` parity) + `pooler_select` SQL + ACL gate.

use crate::acl::{enforce_from_env, platform_tenant_id_from_env};
use crate::acl_gate::{
    gate_source_access, granted_mcp_names, member_group_set, SELECT_MCP_ACL_WITH_NAME_SQL,
    SELECT_MEMBER_GROUPS_SQL, SELECT_SOURCE_ACL_SQL,
};
use crate::pooler_select::{
    bindings_from_rows, context_enabled, context_key, context_response, platform_catalog_eligible,
    user_secrets_namespace, PoolerSelectError, CONTEXT_SQL, SELECT_INPUT_BINDINGS_SQL,
    SELECT_SOURCE_META_SQL, SELECT_USER_META_SQL,
};
use crate::{build_resolve_response_with_bindings, validate_resolve_request};
use aura_tenant_tx::SET_TENANT_GUC_SQL;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use sqlx::postgres::PgRow;
use sqlx::{PgPool, Row};
use std::collections::HashSet;
use uuid::Uuid;

fn row_to_source(row: &PgRow) -> Result<Value, PoolerSelectError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let tenant_id: Uuid = row
        .try_get("tenant_id")
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let config: Value = row
        .try_get::<sqlx::types::Json<Value>, _>("config")
        .map(|j| j.0)
        .unwrap_or_else(|_| json!({}));
    let created_at: Option<DateTime<Utc>> = row.try_get("created_at").ok();
    Ok(json!({
        "id": id.to_string(),
        "tenant_id": tenant_id.to_string(),
        "kind": row.try_get::<String, _>("kind").unwrap_or_default(),
        "name": row.try_get::<String, _>("name").unwrap_or_default(),
        "version": row.try_get::<String, _>("version").unwrap_or_default(),
        "entrypoint": row_opt_str(row, "entrypoint"),
        "function": row_opt_str(row, "function"),
        "bundle_uri": row_opt_str(row, "bundle_uri"),
        "checksum": row_opt_str(row, "checksum"),
        "sig_uri": row_opt_str(row, "sig_uri"),
        "config": config,
        "runtime": row
            .try_get::<String, _>("runtime")
            .unwrap_or_else(|_| "nodejs".into()),
        "status": row_opt_str(row, "status"),
        "inputs": row_opt_json(row, "inputs"),
        "secret_refs": row_opt_json(row, "secret_refs"),
        "created_at": created_at.map(|t| t.to_rfc3339()),
    }))
}

fn row_opt_json(row: &PgRow, col: &str) -> Value {
    match row.try_get::<Option<sqlx::types::Json<Value>>, _>(col) {
        Ok(Some(j)) => j.0,
        Ok(None) | Err(_) => Value::Null,
    }
}

/// Caller-tenant bindings in their own TX (platform fallback ran under another GUC).
/// Errors (e.g. table not yet applied) degrade to "no bindings" — admin values still apply.
async fn load_bindings(
    pool: &PgPool,
    tenant_id: &str,
    principal_id: Option<&str>,
    source: &Value,
) -> Value {
    let inputs = source.get("inputs").cloned().unwrap_or(Value::Null);
    if !inputs.is_array() {
        return Value::Null;
    }
    let ns = user_secrets_namespace();
    let Some(pid) = principal_id.filter(|p| !p.is_empty()) else {
        return bindings_from_rows(&inputs, &[], &ns);
    };
    // Bindings are keyed by the resolved version row (bundle-inputs-user-secrets.md §2).
    let source_id = source.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if source_id.is_empty() {
        return bindings_from_rows(&inputs, &[], &ns);
    }
    let rows: Vec<Value> = async {
        let mut tx = pool.begin().await.ok()?;
        sqlx::query(SET_TENANT_GUC_SQL)
            .bind(tenant_id)
            .execute(&mut *tx)
            .await
            .ok()?;
        let rows = sqlx::query(SELECT_INPUT_BINDINGS_SQL)
            .bind(tenant_id)
            .bind(pid)
            .bind(source_id)
            .fetch_all(&mut *tx)
            .await
            .ok()?;
        tx.commit().await.ok()?;
        Some(
            rows.iter()
                .map(|r| {
                    json!({
                        "input_name": r.try_get::<String, _>("input_name").unwrap_or_default(),
                        "value": row_opt_json(r, "value"),
                        "k8s_name": row_opt_str(r, "k8s_name"),
                    })
                })
                .collect(),
        )
    }
    .await
    .unwrap_or_default();
    bindings_from_rows(&inputs, &rows, &ns)
}

fn row_to_user(row: &PgRow) -> Result<Value, PoolerSelectError> {
    let id: Uuid = row
        .try_get("id")
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let tenant_id: Uuid = row
        .try_get("tenant_id")
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let source_meta_id: Uuid = row
        .try_get("source_meta_id")
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let config: Value = row
        .try_get::<sqlx::types::Json<Value>, _>("config")
        .map(|j| j.0)
        .unwrap_or_else(|_| json!({}));
    let updated_at: Option<DateTime<Utc>> = row.try_get("updated_at").ok();
    Ok(json!({
        "id": id.to_string(),
        "tenant_id": tenant_id.to_string(),
        "source_meta_id": source_meta_id.to_string(),
        "principal_id": row.try_get::<String, _>("principal_id").unwrap_or_default(),
        "config": config,
        "secrets_ref": row_opt_str(row, "secrets_ref"),
        "updated_at": updated_at.map(|t| t.to_rfc3339()),
    }))
}

fn row_opt_str(row: &PgRow, col: &str) -> Value {
    match row.try_get::<Option<String>, _>(col) {
        Ok(Some(s)) => Value::String(s),
        Ok(None) | Err(_) => Value::Null,
    }
}

/// Connect Pooler via sqlx. Caller supplies URL from [`crate::pg_dsn::database_url`].
pub async fn connect_pool(database_url: &str) -> Result<PgPool, PoolerSelectError> {
    PgPool::connect(database_url)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))
}

/// Full resolve: BEGIN → GUC → source_meta → user_meta → COMMIT (Node withTenantTx).
/// Miss on caller tenant → platform catalog TX (`global` only).
pub async fn resolve_with_sqlx_pool(
    pool: &PgPool,
    req: &Value,
) -> Result<Value, PoolerSelectError> {
    validate_resolve_request(req).map_err(PoolerSelectError::Validate)?;
    let tenant_id = req.get("tenant_id").and_then(|v| v.as_str()).unwrap();
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap();
    let name = req.get("name").and_then(|v| v.as_str()).unwrap();
    let version = req.get("version").and_then(|v| v.as_str()).unwrap();
    let principal_id = req["principal"]["id"].as_str();

    let scoped = context_enabled(tenant_id);
    let (source, user, from_platform) = match lookup_in_tenant(
        pool,
        tenant_id,
        kind,
        name,
        version,
        principal_id.filter(|_| !scoped),
    )
    .await?
    {
        Some((s, u)) => (s, u, false),
        None => {
            let platform_id = platform_tenant_id_from_env();
            if platform_id == tenant_id {
                return Ok(json!({
                    "type": "control.resolve.error",
                    "error": "source_not_found",
                }));
            }
            match lookup_in_tenant(pool, &platform_id, kind, name, version, None).await? {
                Some((s, _)) => (s, None, true),
                None => {
                    return Ok(json!({
                        "type": "control.resolve.error",
                        "error": "source_not_found",
                    }));
                }
            }
        }
    };

    let source_id = source
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let lookup_tenant = source
        .get("tenant_id")
        .and_then(|v| v.as_str())
        .unwrap_or(tenant_id);

    let mut tx = pool
        .begin()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    sqlx::query(SET_TENANT_GUC_SQL)
        .bind(lookup_tenant)
        .execute(&mut *tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;

    let acl_rows = load_acl_json_rows(&mut tx, &source_id).await?;
    if from_platform && !platform_catalog_eligible(kind, &source, &acl_rows) {
        tx.commit()
            .await
            .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "source_not_found",
        }));
    }

    let enforce = enforce_from_env();
    let (source, user) = if enforce {
        let pid = principal_id.filter(|p| !p.is_empty()).unwrap_or("");
        // Membership is caller-tenant scoped; for platform fallback use empty groups
        // (global ACL does not need them). Re-bind caller GUC for group lookup when not platform.
        let groups = if from_platform || pid.is_empty() {
            HashSet::new()
        } else {
            let member_rows = load_member_group_rows(&mut tx, pid).await?;
            member_group_set(&member_rows)
        };
        let mcp_acl_rows = load_mcp_acl_name_rows(&mut tx).await?;
        let granted = if pid.is_empty() {
            HashSet::new()
        } else {
            granted_mcp_names(pid, &groups, &mcp_acl_rows)
        };
        let gated = match gate_source_access(
            true,
            kind,
            principal_id,
            &source,
            &acl_rows,
            &groups,
            &granted,
        ) {
            Ok(s) => s,
            Err(deny) => {
                tx.commit()
                    .await
                    .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
                return Ok(json!({
                    "type": "control.resolve.error",
                    "error": deny.as_error(),
                }));
            }
        };
        (gated, user)
    } else {
        (source, user)
    };

    tx.commit()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;

    if scoped {
        let ctx = context_key(req)?;
        if kind == "mcp" && ctx.is_none() {
            return context_response(&source, &[]);
        }
        let pid = principal_id
            .filter(|id| !id.is_empty())
            .ok_or_else(|| PoolerSelectError::Validate("principal_required".into()))?;
        let db = |e: sqlx::Error| PoolerSelectError::Query(e.to_string());
        let mut tx = pool.begin().await.map_err(db)?;
        if let Some(id) = ctx {
            let mut allowed = false;
            let platform = platform_tenant_id_from_env();
            for scope in [tenant_id, platform.as_str()] {
                sqlx::query(SET_TENANT_GUC_SQL)
                    .bind(scope)
                    .execute(&mut *tx)
                    .await
                    .map_err(db)?;
                if let Some(row) = sqlx::query("SELECT * FROM source_meta WHERE id=$1::uuid AND tenant_id=$2::uuid AND kind='agent' AND status='active'")
                    .bind(id).bind(scope).fetch_optional(&mut *tx).await.map_err(db)? {
                    let agent = row_to_source(&row)?;
                    let acl = load_acl_json_rows(&mut tx,id).await?;
                    let groups = member_group_set(&load_member_group_rows(&mut tx,pid).await?);
                    allowed = (scope == tenant_id || platform_catalog_eligible("agent",&agent,&acl))
                        && gate_source_access(enforce,"agent",Some(pid),&agent,&acl,&groups,&HashSet::new()).is_ok();
                    break;
                }
            }
            if !allowed {
                return Ok(json!({"type":"control.resolve.error","error":"context_denied"}));
            }
        }
        sqlx::query(SET_TENANT_GUC_SQL)
            .bind(tenant_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        let rows = sqlx::query(CONTEXT_SQL)
            .bind(tenant_id)
            .bind(pid)
            .bind(&source_id)
            .bind(ctx)
            .fetch_all(&mut *tx)
            .await
            .map_err(db)?;
        let values = rows
            .iter()
            .map(|r| {
                json!({
                    "input_name":row_opt_str(r,"input_name"),"value":row_opt_json(r,"value"),
                    "k8s_name":row_opt_str(r,"k8s_name")
                })
            })
            .collect::<Vec<_>>();
        tx.commit().await.map_err(db)?;
        return context_response(&source, &values);
    }
    let bindings = load_bindings(pool, tenant_id, principal_id, &source).await;
    Ok(build_resolve_response_with_bindings(
        &source,
        user.as_ref(),
        &bindings,
    ))
}

async fn lookup_in_tenant(
    pool: &PgPool,
    tenant_id: &str,
    kind: &str,
    name: &str,
    version: &str,
    principal_id: Option<&str>,
) -> Result<Option<(Value, Option<Value>)>, PoolerSelectError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    sqlx::query(SET_TENANT_GUC_SQL)
        .bind(tenant_id)
        .execute(&mut *tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let source_row = sqlx::query(SELECT_SOURCE_META_SQL)
        .bind(tenant_id)
        .bind(kind)
        .bind(name)
        .bind(version)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let Some(source_row) = source_row else {
        tx.commit()
            .await
            .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
        return Ok(None);
    };
    let source = row_to_source(&source_row)?;
    let source_id = source
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let user = if let Some(pid) = principal_id.filter(|p| !p.is_empty()) {
        let user_row = sqlx::query(SELECT_USER_META_SQL)
            .bind(tenant_id)
            .bind(&source_id)
            .bind(pid)
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
        match user_row {
            Some(r) => Some(row_to_user(&r)?),
            None => None,
        }
    } else {
        None
    };
    tx.commit()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    Ok(Some((source, user)))
}

async fn load_acl_json_rows(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    source_id: &str,
) -> Result<Vec<Value>, PoolerSelectError> {
    let rows = sqlx::query(SELECT_SOURCE_ACL_SQL)
        .bind(source_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "resource_kind": r.try_get::<String, _>("resource_kind").unwrap_or_default(),
                "visibility": r.try_get::<String, _>("visibility").unwrap_or_default(),
                "owner_principal": r.try_get::<Option<String>, _>("owner_principal").ok().flatten(),
                "group_id": r.try_get::<Option<String>, _>("group_id").ok().flatten(),
                "principal_id": r.try_get::<Option<String>, _>("principal_id").ok().flatten(),
            })
        })
        .collect())
}

async fn load_member_group_rows(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    principal_id: &str,
) -> Result<Vec<Value>, PoolerSelectError> {
    let rows = sqlx::query(SELECT_MEMBER_GROUPS_SQL)
        .bind(principal_id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    Ok(rows
        .iter()
        .filter_map(|r| {
            r.try_get::<Option<String>, _>("group_id")
                .ok()
                .flatten()
                .map(|g| json!({ "group_id": g }))
        })
        .collect())
}

async fn load_mcp_acl_name_rows(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<Vec<Value>, PoolerSelectError> {
    let rows = sqlx::query(SELECT_MCP_ACL_WITH_NAME_SQL)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    Ok(rows
        .iter()
        .map(|r| {
            json!({
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "principal_id": r.try_get::<Option<String>, _>("principal_id").ok().flatten(),
                "group_id": r.try_get::<Option<String>, _>("group_id").ok().flatten(),
                "visibility": r.try_get::<String, _>("visibility").unwrap_or_default(),
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Launched by context-postgres.selftest.cjs with an isolated role and schema.
    #[tokio::test]
    #[ignore = "requires the PostgreSQL fixture"]
    async fn live_context_fixture() {
        let env = |name| std::env::var(name).unwrap();
        let scope = env("TEST_SCOPE");
        assert!(
            scope.starts_with("test_")
                && scope.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        );
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&env("AURA_TEST_PG"))
            .await
            .unwrap();
        sqlx::query(&format!("SET ROLE {scope}"))
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(&format!("SET search_path={scope}"))
            .execute(&pool)
            .await
            .unwrap();
        let tenant = env("AURA_CONTEXT_OVERLAY_TENANTS");
        let mut req = json!({"tenant_id":tenant,"kind":"mcp","name":"Notion","version":"1",
            "principal":{"id":"Bob","tenant_id":tenant},"via_agent":true});
        assert!(resolve_with_sqlx_pool(&pool, &req).await.is_err());
        for (agent, secret) in [("TEST_A", "TEST_S1"), ("TEST_B", "TEST_S2")] {
            req["context_agent_id"] = json!(env(agent));
            let out = resolve_with_sqlx_pool(&pool, &req).await.unwrap();
            assert!(
                out["bindings"]["token"]["secret_ref"]
                    .as_str()
                    .unwrap()
                    .contains(&env(secret)),
                "{}",
                out["error"]
            );
        }
        req["principal"]["id"] = json!("Alice");
        let denied = resolve_with_sqlx_pool(&pool, &req).await.unwrap();
        assert_eq!(denied["error"], "context_denied");
        pool.close().await;
    }

    #[test]
    fn sql_constants_stay_transaction_local() {
        assert!(SET_TENANT_GUC_SQL.contains(", true)"));
        assert!(!SET_TENANT_GUC_SQL.contains(", false)"));
        assert!(SELECT_SOURCE_META_SQL.contains("FROM source_meta"));
        assert!(SELECT_USER_META_SQL.contains("FROM user_meta"));
    }
}
