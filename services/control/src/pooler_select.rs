//! Pooler SELECT for `aura.rpc.control.resolve` (Node `pooler-lookup.js` parity).
//! Unit wire: [`RecordingClient`]. Live DSN: [`crate::sqlx_pooler`].

use crate::{build_resolve_response, validate_resolve_request};
use aura_tenant_tx::SET_TENANT_GUC_SQL;
use serde_json::{json, Value};

/// source_meta active row — matches `pooler-lookup.js` column list.
/// Space before each `\` — Rust line-cont skips next-line indent (else `created_atFROM`).
pub const SELECT_SOURCE_META_SQL: &str = "SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, \
                checksum, sig_uri, config, runtime, status, created_at \
           FROM source_meta \
          WHERE tenant_id = $1::uuid \
            AND kind = $2 AND name = $3 AND version = $4 \
            AND status = 'active' \
          LIMIT 1";

/// user_meta overlay — matches `pooler-lookup.js`.
pub const SELECT_USER_META_SQL: &str = "SELECT id, tenant_id, source_meta_id, principal_id, config, secrets_ref, updated_at \
           FROM user_meta \
          WHERE tenant_id = $1::uuid \
            AND source_meta_id = $2::uuid \
            AND principal_id = $3 \
          LIMIT 1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PoolerSelectError {
    TenantIdRequired,
    SessionGucForbidden,
    Query(String),
    Validate(String),
}

impl std::fmt::Display for PoolerSelectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::TenantIdRequired => write!(f, "tenant_id_required"),
            Self::SessionGucForbidden => write!(f, "session_guc_forbidden"),
            Self::Query(e) => write!(f, "{e}"),
            Self::Validate(e) => write!(f, "{e}"),
        }
    }
}

/// Minimal injectable client (Node `client.query` parity · sqlx later).
pub trait PgClient {
    fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, PoolerSelectError>;
}

/// In-memory recorder for unit tests / wire path without live Pooler DSN.
#[derive(Debug, Default)]
pub struct RecordingClient {
    pub calls: Vec<(String, Vec<Value>)>,
    pub source_row: Option<Value>,
    pub user_row: Option<Value>,
}

impl RecordingClient {
    pub fn with_rows(source: Option<Value>, user: Option<Value>) -> Self {
        Self {
            calls: Vec::new(),
            source_row: source,
            user_row: user,
        }
    }
}

impl PgClient for RecordingClient {
    fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, PoolerSelectError> {
        self.calls.push((sql.to_string(), params.to_vec()));
        if sql.contains("set_config('app.tenant_id'") {
            return Ok(vec![json!("ok")]);
        }
        if sql.contains("FROM control_source_acl") || sql.contains("FROM control_group_members") {
            return Ok(vec![]);
        }
        if sql.contains("FROM source_meta") {
            return Ok(self.source_row.clone().into_iter().collect());
        }
        if sql.contains("FROM user_meta") {
            return Ok(self.user_row.clone().into_iter().collect());
        }
        Err(PoolerSelectError::Query("unexpected_sql".into()))
    }
}

fn map_source(row: &Value) -> Value {
    json!({
        "id": row.get("id").cloned().unwrap_or(Value::Null),
        "tenant_id": row.get("tenant_id").cloned().unwrap_or(Value::Null),
        "kind": row.get("kind").cloned().unwrap_or(Value::Null),
        "name": row.get("name").cloned().unwrap_or(Value::Null),
        "version": row.get("version").cloned().unwrap_or(Value::Null),
        "entrypoint": row.get("entrypoint").cloned().unwrap_or(Value::Null),
        "function": row.get("function").cloned().unwrap_or(Value::Null),
        "bundle_uri": row.get("bundle_uri").cloned().unwrap_or(Value::Null),
        "checksum": row.get("checksum").cloned().unwrap_or(Value::Null),
        "sig_uri": row.get("sig_uri").cloned().unwrap_or(Value::Null),
        "config": row.get("config").cloned().unwrap_or_else(|| json!({})),
        "runtime": row.get("runtime").cloned().unwrap_or_else(|| json!("nodejs")),
        "status": row.get("status").cloned().unwrap_or(Value::Null),
        "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
    })
}

fn map_user(row: &Value) -> Value {
    json!({
        "id": row.get("id").cloned().unwrap_or(Value::Null),
        "tenant_id": row.get("tenant_id").cloned().unwrap_or(Value::Null),
        "source_meta_id": row.get("source_meta_id").cloned().unwrap_or(Value::Null),
        "principal_id": row.get("principal_id").cloned().unwrap_or(Value::Null),
        "config": row.get("config").cloned().unwrap_or_else(|| json!({})),
        "secrets_ref": row.get("secrets_ref").cloned().unwrap_or(Value::Null),
        "updated_at": row.get("updated_at").cloned().unwrap_or(Value::Null),
    })
}

/// GUC + source_meta (+ optional user_meta) SELECT — Node `createPoolerLookup` parity.
pub fn lookup_source_user(
    client: &mut dyn PgClient,
    tenant_id: &str,
    kind: &str,
    name: &str,
    version: &str,
    principal_id: Option<&str>,
) -> Result<(Option<Value>, Option<Value>), PoolerSelectError> {
    if tenant_id.trim().is_empty() {
        return Err(PoolerSelectError::TenantIdRequired);
    }
    client.query(SET_TENANT_GUC_SQL, &[json!(tenant_id)])?;
    let src_rows = client.query(
        SELECT_SOURCE_META_SQL,
        &[
            json!(tenant_id),
            json!(kind),
            json!(name),
            json!(version),
        ],
    )?;
    let Some(src_row) = src_rows.first() else {
        return Ok((None, None));
    };
    let source = map_source(src_row);
    let Some(pid) = principal_id.filter(|p| !p.is_empty()) else {
        return Ok((Some(source), None));
    };
    let source_id = source
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let user_rows = client.query(
        SELECT_USER_META_SQL,
        &[json!(tenant_id), json!(source_id), json!(pid)],
    )?;
    let user = user_rows.first().map(map_user);
    Ok((Some(source), user))
}

pub fn platform_catalog_eligible(kind: &str, source: &Value, acl_rows: &[Value]) -> bool {
    use crate::acl::{is_global_catalog_agent, is_global_catalog_mcp};
    use crate::acl_gate::{agent_row_from_acl_rows, mcp_grants_from_acl_rows};
    let config = source.get("config").cloned().unwrap_or_else(|| json!({}));
    if kind == "mcp" {
        return is_global_catalog_mcp(&mcp_grants_from_acl_rows(acl_rows));
    }
    let agent_acl = agent_row_from_acl_rows(acl_rows, &config);
    is_global_catalog_agent(&agent_acl)
}

/// Full resolve via Pooler SELECT SQL (RecordingClient unit path).
pub fn resolve_with_pg_client(
    req: &Value,
    client: &mut dyn PgClient,
) -> Result<Value, PoolerSelectError> {
    use crate::acl::{enforce_from_env, platform_tenant_id_from_env};
    use crate::acl_gate::{
        gate_source_access, granted_mcp_names, member_group_set, SELECT_MEMBER_GROUPS_SQL,
        SELECT_MCP_ACL_WITH_NAME_SQL, SELECT_SOURCE_ACL_SQL,
    };
    use std::collections::HashSet;

    validate_resolve_request(req).map_err(PoolerSelectError::Validate)?;
    let tenant_id = req.get("tenant_id").and_then(|v| v.as_str()).unwrap();
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap();
    let name = req.get("name").and_then(|v| v.as_str()).unwrap();
    let version = req.get("version").and_then(|v| v.as_str()).unwrap();
    let principal_id = req["principal"]["id"].as_str();

    let (mut source, mut user) =
        lookup_source_user(client, tenant_id, kind, name, version, principal_id)?;
    let mut from_platform = false;
    if source.is_none() {
        let platform_id = platform_tenant_id_from_env();
        if platform_id != tenant_id {
            // Platform catalog fallback: no cross-tenant user_meta overlay.
            let (plat_source, _) =
                lookup_source_user(client, &platform_id, kind, name, version, None)?;
            if let Some(s) = plat_source {
                source = Some(s);
                user = None;
                from_platform = true;
            }
        }
    }
    let Some(source) = source else {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "source_not_found",
        }));
    };

    let source_id = source
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let acl_rows = client
        .query(SELECT_SOURCE_ACL_SQL, &[json!(source_id)])
        .unwrap_or_default();

    if from_platform && !platform_catalog_eligible(kind, &source, &acl_rows) {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "source_not_found",
        }));
    }

    if !enforce_from_env() {
        return Ok(build_resolve_response(&source, user.as_ref()));
    }

    let pid = principal_id.unwrap_or("");
    let member_rows = if pid.is_empty() {
        vec![]
    } else {
        client
            .query(SELECT_MEMBER_GROUPS_SQL, &[json!(pid)])
            .unwrap_or_default()
    };
    let groups = member_group_set(&member_rows);
    let mcp_rows = client
        .query(SELECT_MCP_ACL_WITH_NAME_SQL, &[])
        .unwrap_or_default();
    let granted = if pid.is_empty() {
        HashSet::new()
    } else {
        granted_mcp_names(pid, &groups, &mcp_rows)
    };
    match gate_source_access(true, kind, principal_id, &source, &acl_rows, &groups, &granted) {
        Ok(gated) => Ok(build_resolve_response(&gated, user.as_ref())),
        Err(deny) => Ok(json!({
            "type": "control.resolve.error",
            "error": deny.as_error(),
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_source() -> Value {
        json!({
            "id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "tenant_id": "11111111-1111-1111-1111-111111111111",
            "kind": "agent",
            "name": "demo",
            "version": "1.0.0",
            "entrypoint": "main:factory",
            "function": null,
            "bundle_uri": "s3://aura-content/bundles/demo.zip",
            "checksum": "sha256:abc",
            "sig_uri": null,
            "config": {"llm": {"model": "base"}, "timeout_seconds": 10},
            "runtime": "nodejs",
            "status": "active",
            "created_at": "2026-11-19T00:00:00.000Z"
        })
    }

    fn fixture_user() -> Value {
        json!({
            "id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            "tenant_id": "11111111-1111-1111-1111-111111111111",
            "source_meta_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "principal_id": "user-1",
            "config": {"llm": {"model": "override"}},
            "secrets_ref": "k8s:secret/aura-user-demo",
            "updated_at": "2026-11-19T01:00:00.000Z"
        })
    }

    #[test]
    fn select_sql_matches_node_pooler_lookup() {
        assert!(SELECT_SOURCE_META_SQL.contains("FROM source_meta"));
        assert!(SELECT_SOURCE_META_SQL.contains("status = 'active'"));
        assert!(SELECT_SOURCE_META_SQL.contains("tenant_id = $1::uuid"));
        assert!(SELECT_USER_META_SQL.contains("FROM user_meta"));
        assert!(SELECT_USER_META_SQL.contains("source_meta_id = $2::uuid"));
        assert!(SET_TENANT_GUC_SQL.contains(", true)"));
        assert!(!SET_TENANT_GUC_SQL.contains(", false)"));
        // Rust `\` line-cont must keep token boundaries (space before `\`).
        assert!(
            SELECT_SOURCE_META_SQL.contains("created_at FROM source_meta WHERE"),
            "source SQL glued tokens: {SELECT_SOURCE_META_SQL}"
        );
        assert!(
            SELECT_USER_META_SQL.contains("updated_at FROM user_meta WHERE"),
            "user SQL glued tokens: {SELECT_USER_META_SQL}"
        );
        assert!(!SELECT_SOURCE_META_SQL.contains("created_atFROM"));
        assert!(!SELECT_USER_META_SQL.contains("updated_atFROM"));
    }

    #[test]
    fn recording_lookup_emits_guc_then_selects() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let mut client = RecordingClient::with_rows(Some(fixture_source()), Some(fixture_user()));
        let (src, user) = lookup_source_user(
            &mut client,
            tenant,
            "agent",
            "demo",
            "1.0.0",
            Some("user-1"),
        )
        .unwrap();
        assert!(src.is_some());
        assert_eq!(user.as_ref().unwrap()["principal_id"], "user-1");
        assert_eq!(client.calls.len(), 3);
        assert!(client.calls[0].0.contains("set_config('app.tenant_id'"));
        assert_eq!(client.calls[0].1, vec![json!(tenant)]);
        assert!(client.calls[1].0.contains("FROM source_meta"));
        assert_eq!(
            client.calls[1].1,
            vec![json!(tenant), json!("agent"), json!("demo"), json!("1.0.0")]
        );
        assert!(client.calls[2].0.contains("FROM user_meta"));
        assert_eq!(
            client.calls[2].1,
            vec![
                json!(tenant),
                json!("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"),
                json!("user-1")
            ]
        );
    }

    #[test]
    fn resolve_with_pg_client_done_and_missing() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let req = json!({
            "tenant_id": tenant,
            "kind": "agent",
            "name": "demo",
            "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut hit = RecordingClient::with_rows(Some(fixture_source()), Some(fixture_user()));
        let done = resolve_with_pg_client(&req, &mut hit).unwrap();
        assert_eq!(done["type"], "control.resolve.done");
        assert_eq!(done["cfg"]["llm"]["model"], "override");
        assert_eq!(done["secrets_ref"], "k8s:secret/aura-user-demo");
        assert!(done.get("secrets").is_none());

        let mut miss = RecordingClient::with_rows(None, None);
        let err = resolve_with_pg_client(&req, &mut miss).unwrap();
        assert_eq!(err["type"], "control.resolve.error");
        assert_eq!(err["error"], "source_not_found");
        // caller GUC+source miss, then platform GUC+source miss
        assert_eq!(miss.calls.len(), 4);
    }
}
