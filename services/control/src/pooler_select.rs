//! Pooler SELECT for `aura.rpc.control.resolve` (Node `pooler-lookup.js` parity).
//! Unit wire: [`RecordingClient`]. Live DSN: [`crate::sqlx_pooler`].

use crate::{build_resolve_response_with_bindings, validate_resolve_request};
use aura_tenant_tx::SET_TENANT_GUC_SQL;
use serde_json::{json, Value};

/// source_meta active row — matches `pooler-lookup.js` column list.
/// Space before each `\` — Rust line-cont skips next-line indent (else `created_atFROM`).
pub const SELECT_SOURCE_META_SQL: &str =
    "SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, \
                checksum, sig_uri, config, runtime, status, inputs, secret_refs, created_at \
           FROM source_meta \
          WHERE tenant_id = $1::uuid \
            AND kind = $2 AND name = $3 AND version = $4 \
            AND status = 'active' \
          LIMIT 1";

/// user_meta overlay — matches `pooler-lookup.js`.
pub const SELECT_USER_META_SQL: &str =
    "SELECT id, tenant_id, source_meta_id, principal_id, config, secrets_ref, updated_at \
           FROM user_meta \
          WHERE tenant_id = $1::uuid \
            AND source_meta_id = $2::uuid \
            AND principal_id = $3 \
          LIMIT 1";

/// Caller's input bindings for one bundle version (`source_meta.id` · bundle-inputs-user-secrets.md §2 · §4.1).
/// LEFT JOIN keeps the owner check in SQL: a secret row only joins for the same principal.
pub const SELECT_INPUT_BINDINGS_SQL: &str = "SELECT b.input_name, b.value, s.k8s_name \
           FROM control_input_bindings b \
           LEFT JOIN control_user_secrets s \
             ON s.id = b.user_secret_id AND s.tenant_id = b.tenant_id AND s.principal_id = b.principal_id \
          WHERE b.tenant_id = $1::uuid \
            AND b.principal_id = $2 \
            AND b.source_meta_id = $3::uuid";

/// Namespace holding personal secrets (`aus-*`).
pub fn user_secrets_namespace() -> String {
    std::env::var("AURA_USER_SECRETS_NAMESPACE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "aura-mcp-secrets".to_string())
}

/// Rows → `{ input: {secret_ref} | {value} }` for `user_editable` inputs only.
/// `inputs` not an array (legacy source) → `null`.
pub fn bindings_from_rows(inputs: &Value, rows: &[Value], namespace: &str) -> Value {
    let Some(items) = inputs.as_array() else {
        return Value::Null;
    };
    let mut out = serde_json::Map::new();
    for row in rows {
        let Some(name) = row.get("input_name").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(item) = items
            .iter()
            .find(|it| it.get("name").and_then(|v| v.as_str()) == Some(name))
        else {
            continue;
        };
        if item.get("user_editable").and_then(|v| v.as_bool()) != Some(true) {
            continue;
        }
        let secret = item.get("secret").and_then(|v| v.as_bool()) == Some(true);
        if secret {
            if let Some(k8s) = row.get("k8s_name").and_then(|v| v.as_str()) {
                out.insert(
                    name.to_string(),
                    json!({ "secret_ref": format!("k8s:secret/{namespace}/{k8s}#value") }),
                );
            }
        } else if let Some(v) = row.get("value").filter(|v| !v.is_null()) {
            out.insert(name.to_string(), json!({ "value": v }));
        }
    }
    Value::Object(out)
}

pub const CONTEXT_SQL: &str = "SELECT b.input_name,b.value,s.k8s_name
 FROM control_overlays o JOIN control_overlay_bindings b ON b.overlay_id=o.id
 LEFT JOIN control_user_secrets s ON s.id=b.user_secret_id
 AND s.tenant_id=b.tenant_id AND s.principal_id=b.principal_id
 WHERE o.tenant_id=$1::uuid AND o.principal_id=$2 AND o.source_meta_id=$3::uuid
 AND o.context_agent_id IS NOT DISTINCT FROM $4::uuid";

pub fn context_enabled(tenant: &str) -> bool {
    !tenant.is_empty()
        && std::env::var("AURA_CONTEXT_OVERLAY_TENANTS")
            .unwrap_or_default()
            .split(',')
            .any(|id| id.trim() == tenant)
}

pub fn context_key(req: &Value) -> Result<Option<&str>, PoolerSelectError> {
    let via = req["via_agent"] == true;
    let ctx = &req["context_agent_id"];
    if !via && ctx.is_null() {
        return Ok(None);
    }
    if via && req["kind"] == "mcp" {
        if let Some(id) = ctx.as_str().filter(|s| uuid::Uuid::parse_str(s).is_ok()) {
            return Ok(Some(id));
        }
    }
    Err(PoolerSelectError::Validate("invalid_context".into()))
}

pub fn context_response(source: &Value, rows: &[Value]) -> Result<Value, PoolerSelectError> {
    let mut out = build_resolve_response_with_bindings(source, None, &json!({}));
    out["context_mode"] = json!(true);
    for row in rows {
        let name = row["input_name"]
            .as_str()
            .ok_or_else(|| PoolerSelectError::Query("invalid_binding".into()))?;
        let item = source["inputs"]
            .as_array()
            .and_then(|xs| xs.iter().find(|i| i["name"] == name));
        if item.is_some_and(|i| i["secret"] == true) {
            let key = row["k8s_name"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| PoolerSelectError::Query("secret_forbidden".into()))?;
            out["bindings"][name] = json!({"overlay":true,"secret_ref":
                format!("k8s:secret/{}/{key}#value", user_secrets_namespace())});
        } else if !row["value"].is_null() {
            out["cfg"][name] = row["value"].clone();
            out["bindings"][name] = json!({"overlay":true,"value":row["value"]});
        } else {
            return Err(PoolerSelectError::Query("invalid_binding".into()));
        }
    }
    if source["kind"] == "agent" {
        if let Some(items) = source["inputs"].as_array() {
            for item in items {
                if let Some(name) = item["name"].as_str() {
                    if item["required"] == true && out["cfg"][name].is_null() {
                        return Ok(
                            json!({"type":"control.resolve.error","error":"inputs_required","inputs":[name]}),
                        );
                    }
                }
            }
        }
    }
    Ok(out)
}

fn recording_context(
    client: &mut dyn PgClient,
    req: &Value,
    source: &Value,
) -> Result<Value, PoolerSelectError> {
    let ctx = context_key(req)?;
    if req["kind"] == "mcp" && ctx.is_none() {
        return context_response(source, &[]);
    }
    client.query(SET_TENANT_GUC_SQL, &[req["tenant_id"].clone()])?;
    let rows = client.query(
        CONTEXT_SQL,
        &[
            req["tenant_id"].clone(),
            req["principal"]["id"].clone(),
            source["id"].clone(),
            json!(ctx),
        ],
    )?;
    context_response(source, &rows)
}

fn source_has_inputs(source: &Value) -> bool {
    source.get("inputs").map(|v| v.is_array()).unwrap_or(false)
}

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
    pub binding_rows: Vec<Value>,
}

impl RecordingClient {
    pub fn with_rows(source: Option<Value>, user: Option<Value>) -> Self {
        Self {
            calls: Vec::new(),
            source_row: source,
            user_row: user,
            binding_rows: Vec::new(),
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
        if sql == CONTEXT_SQL || sql.contains("FROM control_input_bindings") {
            return Ok(self.binding_rows.clone());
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
        "inputs": row.get("inputs").cloned().unwrap_or(Value::Null),
        "secret_refs": row.get("secret_refs").cloned().unwrap_or(Value::Null),
        "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
    })
}

/// Caller-tenant bindings (re-binds GUC: platform fallback may have switched it).
fn load_bindings(
    client: &mut dyn PgClient,
    tenant_id: &str,
    principal_id: Option<&str>,
    source: &Value,
) -> Value {
    if !source_has_inputs(source) {
        return Value::Null;
    }
    let inputs = source.get("inputs").cloned().unwrap_or(Value::Null);
    let Some(pid) = principal_id.filter(|p| !p.is_empty()) else {
        return bindings_from_rows(&inputs, &[], &user_secrets_namespace());
    };
    let source_id = source.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if source_id.is_empty() {
        return bindings_from_rows(&inputs, &[], &user_secrets_namespace());
    }
    if client
        .query(SET_TENANT_GUC_SQL, &[json!(tenant_id)])
        .is_err()
    {
        return bindings_from_rows(&inputs, &[], &user_secrets_namespace());
    }
    let rows = client
        .query(
            SELECT_INPUT_BINDINGS_SQL,
            &[json!(tenant_id), json!(pid), json!(source_id)],
        )
        .unwrap_or_default();
    bindings_from_rows(&inputs, &rows, &user_secrets_namespace())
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
        &[json!(tenant_id), json!(kind), json!(name), json!(version)],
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
        gate_source_access, granted_mcp_names, member_group_set, SELECT_MCP_ACL_WITH_NAME_SQL,
        SELECT_MEMBER_GROUPS_SQL, SELECT_SOURCE_ACL_SQL,
    };
    use std::collections::HashSet;

    validate_resolve_request(req).map_err(PoolerSelectError::Validate)?;
    let tenant_id = req.get("tenant_id").and_then(|v| v.as_str()).unwrap();
    let kind = req.get("kind").and_then(|v| v.as_str()).unwrap();
    let name = req.get("name").and_then(|v| v.as_str()).unwrap();
    let version = req.get("version").and_then(|v| v.as_str()).unwrap();
    let principal_id = req["principal"]["id"].as_str();

    let (mut source, mut user) = lookup_source_user(
        client,
        tenant_id,
        kind,
        name,
        version,
        principal_id.filter(|_| !context_enabled(tenant_id)),
    )?;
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
        if context_enabled(tenant_id) {
            return recording_context(client, req, &source);
        }
        let bindings = load_bindings(client, tenant_id, principal_id, &source);
        return Ok(build_resolve_response_with_bindings(
            &source,
            user.as_ref(),
            &bindings,
        ));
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
    match gate_source_access(
        true,
        kind,
        principal_id,
        &source,
        &acl_rows,
        &groups,
        &granted,
    ) {
        Ok(gated) => {
            if context_enabled(tenant_id) {
                return recording_context(client, req, &gated);
            }
            let bindings = load_bindings(client, tenant_id, principal_id, &gated);
            Ok(build_resolve_response_with_bindings(
                &gated,
                user.as_ref(),
                &bindings,
            ))
        }
        Err(deny) => Ok(json!({
            "type": "control.resolve.error",
            "error": deny.as_error(),
        })),
    }
}

#[cfg(test)]
mod scoped_cases {
    use super::*;

    #[test]
    fn distinguish_direct_and_missing_context() {
        let id = "00000000-0000-4000-a000-000000000001";
        assert_eq!(context_key(&json!({"kind":"mcp"})).unwrap(), None);
        assert!(context_key(&json!({"kind":"agent","context_agent_id":id})).is_err());
        assert!(context_key(&json!({"kind":"mcp","via_agent":true})).is_err());
        assert!(context_key(&json!({"kind":"mcp","context_agent_id":id})).is_err());
        let req = json!({"kind":"mcp","via_agent":true,"context_agent_id":id});
        assert_eq!(context_key(&req).unwrap(), Some(id));
    }

    #[test]
    fn admin_fields_and_missing_secret() {
        let src = json!({"status":"active","inputs":[{"name":"token","secret":true}]});
        let out = context_response(&src, &[json!({"input_name":"timeout","value":0})]).unwrap();
        assert_eq!(out["cfg"]["timeout"], 0);
        assert!(context_response(&src, &[json!({"input_name":"token"})]).is_err());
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
    fn bindings_shared_cases() {
        let fixture: Value =
            serde_json::from_str(include_str!("../testdata/resolve-bindings.cases.json")).unwrap();
        let ns = fixture["namespace"].as_str().unwrap();
        for c in fixture["cases"].as_array().unwrap() {
            let rows: Vec<Value> = c["rows"].as_array().unwrap().clone();
            assert_eq!(
                bindings_from_rows(&c["inputs"], &rows, ns),
                c["expect"],
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn resolve_returns_inputs_and_caller_bindings() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let mut src = fixture_source();
        src["kind"] = json!("mcp");
        src["name"] = json!("notion");
        src["inputs"] = json!([
            {"name": "token", "type": "string", "secret": true, "user_editable": true}
        ]);
        src["secret_refs"] = json!({"token": "k8s:secret/aura-mcp-secrets/notion-admin#token"});
        let req = json!({
            "tenant_id": tenant, "kind": "mcp", "name": "notion", "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut client = RecordingClient::with_rows(Some(src), None);
        client.binding_rows =
            vec![json!({"input_name": "token", "value": null, "k8s_name": "aus-a"})];
        let done = resolve_with_pg_client(&req, &mut client).unwrap();
        assert_eq!(done["type"], "control.resolve.done");
        assert_eq!(done["inputs"][0]["name"], "token");
        assert_eq!(
            done["secret_refs"]["token"],
            "k8s:secret/aura-mcp-secrets/notion-admin#token"
        );
        assert_eq!(
            done["bindings"]["token"]["secret_ref"],
            "k8s:secret/aura-mcp-secrets/aus-a#value"
        );
        let bind_call = client
            .calls
            .iter()
            .find(|(sql, _)| sql.contains("FROM control_input_bindings"))
            .expect("bindings query");
        assert_eq!(
            bind_call.1,
            vec![
                json!(tenant),
                json!("user-1"),
                json!("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")
            ]
        );
        assert!(bind_call.0.contains("b.source_meta_id = $3::uuid"));
        assert!(done.get("secrets").is_none());
    }

    #[test]
    fn bindings_sql_takes_three_params() {
        // sqlx_pooler binds exactly tenant, principal, source id — keep them in step.
        assert!(SELECT_INPUT_BINDINGS_SQL.contains("$3::uuid"));
        assert!(!SELECT_INPUT_BINDINGS_SQL.contains("$4"));
    }

    #[test]
    fn legacy_source_skips_bindings_query() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let req = json!({
            "tenant_id": tenant, "kind": "agent", "name": "demo", "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut client = RecordingClient::with_rows(Some(fixture_source()), None);
        let done = resolve_with_pg_client(&req, &mut client).unwrap();
        assert!(done["inputs"].is_null());
        assert!(done["secret_refs"].is_null());
        assert!(done["bindings"].is_null());
        assert!(!client
            .calls
            .iter()
            .any(|(sql, _)| sql.contains("control_input_bindings")));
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
