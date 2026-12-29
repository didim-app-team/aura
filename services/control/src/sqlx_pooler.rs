//! Live sqlx Pooler path for `aura.rpc.control.resolve`.
//! Transaction-local GUC (Node `withTenantTx` parity) + `pooler_select` SQL + ACL gate.

use crate::acl::{enforce_from_env, overlay_allowed, platform_tenant_id_from_env};
use crate::acl_gate::{
    gate_source_access, granted_mcp_names, member_group_set, SELECT_MEMBER_GROUPS_SQL,
    SELECT_MCP_ACL_WITH_NAME_SQL, SELECT_SOURCE_ACL_SQL,
};
use crate::pooler_select::{
    attach_capture_content, platform_catalog_eligible, user_secrets_namespace, PoolerSelectError,
    SELECT_CAPTURE_CONTENT_SQL, SELECT_SOURCE_META_SQL, SELECT_USER_META_BY_ID_SQL, SELECT_USER_META_ITEMS_SQL,
};
use crate::tool_policies::{self, SELECT_TOOL_POLICIES_SQL};
use crate::{build_resolve_response_with_overlay, validate_resolve_request};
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
        "ephemeral": row.try_get::<bool, _>("ephemeral").unwrap_or(false),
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
    let updated_at: Option<DateTime<Utc>> = row.try_get("updated_at").ok();
    Ok(json!({
        "id": id.to_string(),
        "tenant_id": tenant_id.to_string(),
        "source_meta_id": source_meta_id.to_string(),
        "principal_id": row.try_get::<String, _>("principal_id").unwrap_or_default(),
        "visibility": row.try_get::<String, _>("visibility").unwrap_or_else(|_| "private".into()),
        "owner_principal": row_opt_str(row, "owner_principal"),
        "group_id": row_opt_str(row, "group_id"),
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

/// Full resolve. `kind=mcp` also carries `tool_policies` (hitl-approval.md §3.4); a failed policy
/// read is reported as `unavailable`, never dropped.
pub async fn resolve_with_sqlx_pool(
    pool: &PgPool,
    req: &Value,
) -> Result<Value, PoolerSelectError> {
    let mut done = resolve_source_with_sqlx_pool(pool, req).await?;
    if req["kind"] == "mcp" && done["type"] == "control.resolve.done" {
        let get = |k: &str| req[k].as_str().unwrap_or("");
        let policies = match load_tool_policies(pool, get("tenant_id"), get("name"), get("version")).await {
            Ok(p) => p,
            Err(e) => {
                eprintln!("aura-control-resolve: tool policy read failed: {e}");
                tool_policies::unavailable()
            }
        };
        tool_policies::attach(&mut done, policies);
    }
    if req["kind"] == "agent" && done["type"] == "control.resolve.done" {
        let tenant_id = req["tenant_id"].as_str().unwrap_or("");
        let on = match capture_content(pool, tenant_id).await {
            Ok(on) => on,
            Err(e) => {
                eprintln!("aura-control-resolve: capture_content read failed: {e}");
                None
            }
        };
        attach_capture_content(&mut done, on);
    }
    Ok(done)
}

async fn capture_content(pool: &PgPool, tenant_id: &str) -> Result<Option<bool>, PoolerSelectError> {
    let q = |e: sqlx::Error| PoolerSelectError::Query(e.to_string());
    let mut tx = pool.begin().await.map_err(q)?;
    sqlx::query(SET_TENANT_GUC_SQL).bind(tenant_id).execute(&mut *tx).await.map_err(q)?;
    let row = sqlx::query(SELECT_CAPTURE_CONTENT_SQL)
        .bind(tenant_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(q)?;
    tx.commit().await.map_err(q)?;
    Ok(row.and_then(|r| r.try_get::<bool, _>("capture_content").ok()))
}

async fn load_tool_policies(
    pool: &PgPool,
    tenant_id: &str,
    server: &str,
    version: &str,
) -> Result<Value, PoolerSelectError> {
    let platform_id = platform_tenant_id_from_env();
    let tenant = tool_policy_rows(pool, tenant_id, server, version).await?;
    let platform = if platform_id == tenant_id {
        vec![]
    } else {
        tool_policy_rows(pool, &platform_id, server, version).await?
    };
    Ok(tool_policies::compose(&tenant, &platform))
}

async fn tool_policy_rows(
    pool: &PgPool,
    tenant_id: &str,
    server: &str,
    version: &str,
) -> Result<Vec<Value>, PoolerSelectError> {
    let q = |e: sqlx::Error| PoolerSelectError::Query(e.to_string());
    let mut tx = pool.begin().await.map_err(q)?;
    sqlx::query(SET_TENANT_GUC_SQL).bind(tenant_id).execute(&mut *tx).await.map_err(q)?;
    let rows = sqlx::query(SELECT_TOOL_POLICIES_SQL)
        .bind(tenant_id)
        .bind(server)
        .bind(version)
        .fetch_all(&mut *tx)
        .await
        .map_err(q)?;
    tx.commit().await.map_err(q)?;
    rows.iter()
        .map(|r| {
            Ok(json!({
                "version": r.try_get::<Option<String>, _>("version").map_err(q)?,
                "tool": r.try_get::<String, _>("tool").map_err(q)?,
                "mode": r.try_get::<String, _>("mode").map_err(q)?,
                "risk": r.try_get::<String, _>("risk").map_err(q)?,
                "timeout_s": r.try_get::<i32, _>("timeout_s").map_err(q)?,
            }))
        })
        .collect()
}

/// BEGIN → GUC → source_meta (+ platform fallback) → bundle ACL → optional overlay_id TX + ACL + items.
async fn resolve_source_with_sqlx_pool(
    pool: &PgPool,
    req: &Value,
) -> Result<Value, PoolerSelectError> {
    validate_resolve_request(req).map_err(PoolerSelectError::Validate)?;
    let tenant_id = req.get("tenant_id").and_then(|v| v.as_str()).unwrap();
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap();
    let name = req.get("name").and_then(|v| v.as_str()).unwrap();
    let version = req.get("version").and_then(|v| v.as_str()).unwrap();
    let principal_id = req["principal"]["id"].as_str();
    let overlay_id = req
        .get("overlay_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());

    let (source, from_platform) =
        match lookup_source_in_tenant(pool, tenant_id, kind, name, version).await? {
            Some(s) => (s, false),
            None => {
                let platform_id = platform_tenant_id_from_env();
                if platform_id == tenant_id {
                    return Ok(json!({
                        "type": "control.resolve.error",
                        "error": "source_not_found",
                    }));
                }
                match lookup_source_in_tenant(pool, &platform_id, kind, name, version).await? {
                    Some(s) => (s, true),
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

    let pid = principal_id.filter(|p| !p.is_empty()).unwrap_or("");
    let enforce = enforce_from_env();
    let mut caller_groups: Option<HashSet<String>> = None;
    let source = if enforce {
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
        match gate_source_access(
            true,
            kind,
            principal_id,
            &source,
            &acl_rows,
            &groups,
            &granted,
        ) {
            Ok(s) => {
                if !from_platform {
                    caller_groups = Some(groups);
                }
                s
            }
            Err(deny) => {
                tx.commit()
                    .await
                    .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
                return Ok(json!({
                    "type": "control.resolve.error",
                    "error": deny.as_error(),
                }));
            }
        }
    } else {
        source
    };

    tx.commit()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;

    let ns = user_secrets_namespace();
    let Some(ov_id) = overlay_id else {
        return Ok(build_resolve_response_with_overlay(&source, None, &[], &ns));
    };

    // Overlay + items live in caller's tenant_id (even when source came from platform catalog).
    let mut ov_tx = pool
        .begin()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    sqlx::query(SET_TENANT_GUC_SQL)
        .bind(tenant_id)
        .execute(&mut *ov_tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let ov_row = sqlx::query(SELECT_USER_META_BY_ID_SQL)
        .bind(tenant_id)
        .bind(ov_id)
        .bind(&source_id)
        .fetch_optional(&mut *ov_tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    let Some(ov_row) = ov_row else {
        ov_tx
            .commit()
            .await
            .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "overlay_not_found",
        }));
    };
    let overlay = row_to_user(&ov_row)?;

    let groups_for_ov = match caller_groups {
        Some(g) => g,
        None => {
            if overlay.get("visibility").and_then(|v| v.as_str()) == Some("group") && !pid.is_empty()
            {
                let member_rows = load_member_group_rows(&mut ov_tx, pid).await?;
                member_group_set(&member_rows)
            } else {
                HashSet::new()
            }
        }
    };
    if !overlay_allowed(pid, &groups_for_ov, &overlay) {
        ov_tx
            .commit()
            .await
            .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "acl_denied",
        }));
    }

    let raw_items = sqlx::query(SELECT_USER_META_ITEMS_SQL)
        .bind(tenant_id)
        .bind(ov_id)
        .fetch_all(&mut *ov_tx)
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    ov_tx
        .commit()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;

    let items: Vec<Value> = raw_items
        .iter()
        .map(|r| {
            json!({
                "key": r.try_get::<String, _>("key").unwrap_or_default(),
                "value": row_opt_json(r, "value"),
                "user_secret_id": row_opt_str(r, "user_secret_id"),
                "secret_ref": row_opt_str(r, "secret_ref"),
                "k8s_name": row_opt_str(r, "k8s_name"),
            })
        })
        .collect();

    Ok(build_resolve_response_with_overlay(
        &source,
        Some(&overlay),
        &items,
        &ns,
    ))
}

async fn lookup_source_in_tenant(
    pool: &PgPool,
    tenant_id: &str,
    kind: &str,
    name: &str,
    version: &str,
) -> Result<Option<Value>, PoolerSelectError> {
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
    let source = match source_row {
        Some(r) => Some(row_to_source(&r)?),
        None => None,
    };
    tx.commit()
        .await
        .map_err(|e| PoolerSelectError::Query(e.to_string()))?;
    Ok(source)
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

    #[test]
    fn sql_constants_stay_transaction_local() {
        assert!(SET_TENANT_GUC_SQL.contains(", true)"));
        assert!(!SET_TENANT_GUC_SQL.contains(", false)"));
        assert!(SELECT_SOURCE_META_SQL.contains("FROM source_meta"));
        assert!(SELECT_USER_META_BY_ID_SQL.contains("FROM user_meta"));
        assert!(SELECT_USER_META_ITEMS_SQL.contains("FROM user_meta_items"));
    }
}
