//! Pooler SELECT for `aura.rpc.control.resolve` (Node `pooler-lookup.js` parity).
//! Unit wire: [`RecordingClient`]. Live DSN: [`crate::sqlx_pooler`].

use crate::tool_policies::{self, SELECT_TOOL_POLICIES_SQL};
use crate::{build_resolve_response_with_overlay, validate_resolve_request};
use aura_tenant_tx::SET_TENANT_GUC_SQL;
use serde_json::{json, Value};

/// source_meta active row — matches `pooler-lookup.js` column list.
/// Space before each `\` — Rust line-cont skips next-line indent (else `created_atFROM`).
pub const SELECT_SOURCE_META_SQL: &str = "SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri, \
                checksum, sig_uri, config, runtime, status, ephemeral, inputs, secret_refs, created_at \
           FROM source_meta \
          WHERE tenant_id = $1::uuid \
            AND kind = $2 AND name = $3 AND version = $4 \
            AND status = 'active' \
          LIMIT 1";

/// Explicit overlay header lookup by `overlay_id` + `source_meta_id` (caller tenant GUC).
pub const SELECT_USER_META_BY_ID_SQL: &str = "SELECT id, tenant_id, source_meta_id, principal_id, \
                visibility, owner_principal, group_id::text AS group_id, updated_at \
           FROM user_meta \
          WHERE tenant_id = $1::uuid \
            AND id = $2::uuid \
            AND source_meta_id = $3::uuid \
          LIMIT 1";

/// Child key/value items for a resolved overlay (`user_meta_items` LEFT JOIN `control_user_secrets`).
pub const SELECT_USER_META_ITEMS_SQL: &str = "SELECT i.key, i.value, i.user_secret_id::text AS user_secret_id, \
                i.secret_ref, s.k8s_name \
           FROM user_meta_items i \
           LEFT JOIN control_user_secrets s \
             ON s.id = i.user_secret_id AND s.tenant_id = i.tenant_id \
          WHERE i.tenant_id = $1::uuid \
            AND i.overlay_id = $2::uuid";

/// Caller tenant's prompt/response capture opt-in (agent-observability-phoenix.md §4).
pub const SELECT_CAPTURE_CONTENT_SQL: &str =
    "SELECT capture_content FROM tenant_meta WHERE id = $1::uuid";

/// `kind=agent` done responses carry `capture_content`; a missing row or failed read is `false`.
pub fn attach_capture_content(done: &mut Value, on: Option<bool>) {
    done["capture_content"] = json!(on.unwrap_or(false));
}

/// Namespace holding personal secrets (`aus-*`).
pub fn user_secrets_namespace() -> String {
    std::env::var("AURA_USER_SECRETS_NAMESPACE")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "aura-mcp-secrets".to_string())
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
    pub item_rows: Vec<Value>,
    pub member_group_rows: Vec<Value>,
    /// (tenant_id, rows) — a tenant that is not listed has none.
    pub policy_rows: Vec<(String, Vec<Value>)>,
    pub policy_error: bool,
    /// `tenant_meta.capture_content` of the queried tenant (`None` = no row).
    pub capture_content: Option<bool>,
}

impl RecordingClient {
    pub fn with_rows(source: Option<Value>, user: Option<Value>) -> Self {
        Self { source_row: source, user_row: user, ..Self::default() }
    }
}

impl PgClient for RecordingClient {
    fn query(&mut self, sql: &str, params: &[Value]) -> Result<Vec<Value>, PoolerSelectError> {
        self.calls.push((sql.to_string(), params.to_vec()));
        if sql.contains("set_config('app.tenant_id'") {
            return Ok(vec![json!("ok")]);
        }
        if sql.contains("FROM control_tool_policies") {
            if self.policy_error {
                return Err(PoolerSelectError::Query("policy_table_missing".into()));
            }
            let hit = self.policy_rows.iter().find(|(t, _)| Some(t.as_str()) == params[0].as_str());
            return Ok(hit.map(|(_, r)| r.clone()).unwrap_or_default());
        }
        if sql.contains("FROM tenant_meta") {
            return Ok(self.capture_content.map(|on| json!({ "capture_content": on })).into_iter().collect());
        }
        if sql.contains("FROM control_source_acl") {
            return Ok(vec![]);
        }
        if sql.contains("FROM control_group_members") {
            return Ok(self.member_group_rows.clone());
        }
        if sql.contains("FROM source_meta") {
            return Ok(self.source_row.clone().into_iter().collect());
        }
        if sql.contains("FROM user_meta_items") {
            return Ok(self.item_rows.clone());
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
        "ephemeral": json!(
            (row.get("ephemeral").and_then(|v| v.as_bool()).unwrap_or(false)
                || row.get("ephemeral").and_then(|v| v.as_str()) == Some("t"))
        ),
        "inputs": row.get("inputs").cloned().unwrap_or(Value::Null),
        "secret_refs": row.get("secret_refs").cloned().unwrap_or(Value::Null),
        "created_at": row.get("created_at").cloned().unwrap_or(Value::Null),
    })
}

fn map_user(row: &Value) -> Value {
    json!({
        "id": row.get("id").cloned().unwrap_or(Value::Null),
        "tenant_id": row.get("tenant_id").cloned().unwrap_or(Value::Null),
        "source_meta_id": row.get("source_meta_id").cloned().unwrap_or(Value::Null),
        "principal_id": row.get("principal_id").cloned().unwrap_or(Value::Null),
        "visibility": row.get("visibility").cloned().unwrap_or_else(|| json!("private")),
        "owner_principal": row.get("owner_principal").cloned().unwrap_or(Value::Null),
        "group_id": row.get("group_id").cloned().unwrap_or(Value::Null),
        "updated_at": row.get("updated_at").cloned().unwrap_or(Value::Null),
    })
}

/// GUC + source_meta SELECT (`user_meta` is queried only when `overlay_id` is requested).
pub fn lookup_source_only(
    client: &mut dyn PgClient,
    tenant_id: &str,
    kind: &str,
    name: &str,
    version: &str,
) -> Result<Option<Value>, PoolerSelectError> {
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
    Ok(src_rows.first().map(map_source))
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

/// Caller tenant ∪ platform approval policies of one MCP version.
fn load_tool_policies(
    client: &mut dyn PgClient,
    tenant_id: &str,
    server: &str,
    version: &str,
) -> Result<Value, PoolerSelectError> {
    let platform_id = crate::acl::platform_tenant_id_from_env();
    let mut read = |t: &str| {
        client.query(SET_TENANT_GUC_SQL, &[json!(t)])?;
        client.query(SELECT_TOOL_POLICIES_SQL, &[json!(t), json!(server), json!(version)])
    };
    let tenant = read(tenant_id)?;
    let platform = if platform_id == tenant_id { vec![] } else { read(&platform_id)? };
    Ok(tool_policies::compose(&tenant, &platform))
}

/// Full resolve via Pooler SELECT SQL (RecordingClient unit path).
/// `kind=mcp` also carries `tool_policies`; a failed policy read is reported, never dropped.
pub fn resolve_with_pg_client(
    req: &Value,
    client: &mut dyn PgClient,
) -> Result<Value, PoolerSelectError> {
    let mut done = resolve_source_with_pg_client(req, client)?;
    if req["kind"] == "mcp" && done["type"] == "control.resolve.done" {
        let get = |k: &str| req[k].as_str().unwrap_or("");
        let policies = load_tool_policies(client, get("tenant_id"), get("name"), get("version"))
            .unwrap_or_else(|_| tool_policies::unavailable());
        tool_policies::attach(&mut done, policies);
    }
    if req["kind"] == "agent" && done["type"] == "control.resolve.done" {
        let tenant_id = req["tenant_id"].as_str().unwrap_or("");
        let on = client
            .query(SET_TENANT_GUC_SQL, &[json!(tenant_id)])
            .and_then(|_| client.query(SELECT_CAPTURE_CONTENT_SQL, &[json!(tenant_id)]))
            .ok()
            .and_then(|rows| rows.first().and_then(|r| r["capture_content"].as_bool()));
        attach_capture_content(&mut done, on);
    }
    Ok(done)
}

fn resolve_source_with_pg_client(
    req: &Value,
    client: &mut dyn PgClient,
) -> Result<Value, PoolerSelectError> {
    use crate::acl::{enforce_from_env, overlay_allowed, platform_tenant_id_from_env};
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
    let overlay_id = req
        .get("overlay_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());

    let mut source = lookup_source_only(client, tenant_id, kind, name, version)?;
    let mut from_platform = false;
    if source.is_none() {
        let platform_id = platform_tenant_id_from_env();
        if platform_id != tenant_id {
            if let Some(s) = lookup_source_only(client, &platform_id, kind, name, version)? {
                source = Some(s);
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
        .query(SELECT_SOURCE_ACL_SQL, &[json!(source_id.clone())])
        .unwrap_or_default();

    if from_platform && !platform_catalog_eligible(kind, &source, &acl_rows) {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "source_not_found",
        }));
    }

    let pid = principal_id.unwrap_or("");
    let mut caller_groups: Option<HashSet<String>> = None;
    let gated_source = if enforce_from_env() {
        let member_rows = if pid.is_empty() || from_platform {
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
            Ok(gated) => {
                if !from_platform {
                    caller_groups = Some(groups);
                }
                gated
            }
            Err(deny) => {
                return Ok(json!({
                    "type": "control.resolve.error",
                    "error": deny.as_error(),
                }));
            }
        }
    } else {
        source
    };

    let ns = user_secrets_namespace();
    let Some(ov_id) = overlay_id else {
        return Ok(build_resolve_response_with_overlay(&gated_source, None, &[], &ns));
    };

    // Overlay always lives in caller's tenant_id (even when source came from platform catalog).
    client.query(SET_TENANT_GUC_SQL, &[json!(tenant_id)])?;
    let ov_rows = client.query(
        SELECT_USER_META_BY_ID_SQL,
        &[json!(tenant_id), json!(ov_id), json!(source_id)],
    )?;
    let Some(ov_row) = ov_rows.first() else {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "overlay_not_found",
        }));
    };
    let overlay = map_user(ov_row);

    let groups_for_ov = match caller_groups {
        Some(g) => g,
        None => {
            if overlay.get("visibility").and_then(|v| v.as_str()) == Some("group") && !pid.is_empty() {
                let rows = client
                    .query(SELECT_MEMBER_GROUPS_SQL, &[json!(pid)])
                    .unwrap_or_default();
                member_group_set(&rows)
            } else {
                HashSet::new()
            }
        }
    };
    if !overlay_allowed(pid, &groups_for_ov, &overlay) {
        return Ok(json!({
            "type": "control.resolve.error",
            "error": "acl_denied",
        }));
    }

    let items = client
        .query(SELECT_USER_META_ITEMS_SQL, &[json!(tenant_id), json!(ov_id)])
        .unwrap_or_default();
    Ok(build_resolve_response_with_overlay(
        &gated_source,
        Some(&overlay),
        &items,
        &ns,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::overlay_items_from_rows;

    fn fixture_source() -> Value {
        json!({
            "id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "tenant_id": "11111111-1111-1111-1111-111111111111",
            "kind": "mcp",
            "name": "notion",
            "version": "1.0.0",
            "entrypoint": "main:factory",
            "function": null,
            "bundle_uri": "s3://aura-content/bundles/notion.zip",
            "checksum": "sha256:abc",
            "sig_uri": null,
            "config": {"llm": {"model": "base"}, "timeout_seconds": 10},
            "runtime": "nodejs",
            "status": "active",
            "inputs": [{"name": "token", "type": "string", "secret": true, "user_editable": true}],
            "secret_refs": {"token": "k8s:secret/aura-mcp-secrets/notion-admin#token"},
            "created_at": "2026-11-19T00:00:00.000Z"
        })
    }

    fn fixture_overlay(vis: &str, owner: &str, group_id: Option<&str>) -> Value {
        json!({
            "id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            "tenant_id": "11111111-1111-1111-1111-111111111111",
            "source_meta_id": "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            "principal_id": owner,
            "visibility": vis,
            "owner_principal": owner,
            "group_id": group_id,
            "updated_at": "2026-11-19T01:00:00.000Z"
        })
    }

    #[test]
    fn select_sql_constants_preserve_token_boundaries() {
        assert!(SELECT_SOURCE_META_SQL.contains("FROM source_meta"));
        assert!(SELECT_SOURCE_META_SQL.contains("status = 'active'"));
        assert!(SELECT_SOURCE_META_SQL.contains("ephemeral"));
        assert!(SELECT_USER_META_BY_ID_SQL.contains("FROM user_meta"));
        assert!(SELECT_USER_META_BY_ID_SQL.contains("id = $2::uuid"));
        assert!(SELECT_USER_META_BY_ID_SQL.contains("source_meta_id = $3::uuid"));
        assert!(SELECT_USER_META_ITEMS_SQL.contains("FROM user_meta_items"));
        assert!(SET_TENANT_GUC_SQL.contains(", true)"));
        assert!(!SET_TENANT_GUC_SQL.contains(", false)"));
        assert!(!SELECT_SOURCE_META_SQL.contains("created_atFROM"));
        assert!(!SELECT_USER_META_BY_ID_SQL.contains("updated_atFROM"));
    }

    #[test]
    fn overlay_items_shared_cases() {
        let fixture: Value =
            serde_json::from_str(include_str!("../testdata/resolve-overlay-items.cases.json"))
                .unwrap();
        let ns = fixture["namespace"].as_str().unwrap();
        for c in fixture["cases"].as_array().unwrap() {
            let rows: Vec<Value> = c["rows"].as_array().unwrap().clone();
            let (cfg, srefs) = overlay_items_from_rows(&rows, ns);
            assert_eq!(cfg, c["expect_cfg"], "{}", c["name"]);
            assert_eq!(srefs, c["expect_secret_refs"], "{}", c["name"]);
        }
    }

    #[test]
    fn resolve_without_overlay_id_skips_user_meta_and_uses_bundle() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let req = json!({
            "tenant_id": tenant,
            "kind": "mcp",
            "name": "notion",
            "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut client = RecordingClient::with_rows(
            Some(fixture_source()),
            Some(fixture_overlay("private", "user-1", None)),
        );
        let done = resolve_with_pg_client(&req, &mut client).unwrap();
        assert_eq!(done["type"], "control.resolve.done");
        assert!(done["user"].is_null());
        assert_eq!(done["cfg"]["llm"]["model"], "base");
        assert_eq!(
            done["secret_refs"]["token"],
            "k8s:secret/aura-mcp-secrets/notion-admin#token"
        );
        assert!(
            !client.calls.iter().any(|(sql, _)| sql.contains("FROM user_meta")),
            "must not query user_meta when overlay_id is omitted"
        );
    }

    #[test]
    fn mcp_resolve_carries_tool_policies_and_reports_a_failed_read() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let req = json!({
            "tenant_id": tenant, "kind": "mcp", "name": "notion", "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let row = |mode: &str, tool: &str| json!({"version": null, "tool": tool, "mode": mode, "risk": "high", "timeout_s": 60, "approver": "self"});
        let mut client = RecordingClient::with_rows(Some(fixture_source()), None);
        client.policy_rows = vec![
            (tenant.into(), vec![row("auto", "delete_page")]),
            (crate::acl::platform_tenant_id_from_env(), vec![row("deny", "delete_page")]),
        ];
        let done = resolve_with_pg_client(&req, &mut client).unwrap();
        assert_eq!(done["tool_policies"]["status"], "ok");
        assert_eq!(done["tool_policies"]["tools"]["delete_page"]["mode"], "deny");

        client.policy_error = true;
        let done = resolve_with_pg_client(&req, &mut client).unwrap();
        assert_eq!(done["type"], "control.resolve.done");
        assert_eq!(done["tool_policies"], json!({"status": "unavailable"}));
    }

    #[test]
    fn agent_resolve_carries_the_caller_tenant_capture_content_opt_in() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let req = json!({
            "tenant_id": tenant, "kind": "agent", "name": "notion", "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut src = fixture_source();
        src["kind"] = json!("agent");

        let mut on = RecordingClient::with_rows(Some(src.clone()), None);
        on.capture_content = Some(true);
        let done = resolve_with_pg_client(&req, &mut on).unwrap();
        assert_eq!(done["capture_content"], true);
        let read = on.calls.iter().find(|(sql, _)| sql.contains("FROM tenant_meta")).unwrap();
        assert_eq!(read.1, vec![json!(tenant)]);

        let mut missing = RecordingClient::with_rows(Some(src), None);
        let done = resolve_with_pg_client(&req, &mut missing).unwrap();
        assert_eq!(done["capture_content"], false, "no tenant row → off");

        let mcp = json!({
            "tenant_id": tenant, "kind": "mcp", "name": "notion", "version": "1.0.0",
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut m = RecordingClient::with_rows(Some(fixture_source()), None);
        m.capture_content = Some(true);
        let done = resolve_with_pg_client(&mcp, &mut m).unwrap();
        assert!(done.get("capture_content").is_none(), "mcp resolve does not carry it");
    }

    #[test]
    fn resolve_with_overlay_id_checks_visibility_and_merges_items() {
        let tenant = "11111111-1111-1111-1111-111111111111";
        let ov_id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

        // 1) Owner accesses private overlay -> merges items
        let req_owner = json!({
            "tenant_id": tenant, "kind": "mcp", "name": "notion", "version": "1.0.0",
            "overlay_id": ov_id,
            "principal": {"id": "user-1", "tenant_id": tenant}
        });
        let mut hit = RecordingClient::with_rows(
            Some(fixture_source()),
            Some(fixture_overlay("private", "user-1", None)),
        );
        hit.item_rows = vec![
            json!({"key": "llm", "value": {"model": "override"}}),
            json!({"key": "token", "user_secret_id": "44444444-4444-4444-4444-444444444444", "k8s_name": "aus-a"}),
        ];
        let done = resolve_with_pg_client(&req_owner, &mut hit).unwrap();
        assert_eq!(done["type"], "control.resolve.done");
        assert_eq!(done["user"]["id"], ov_id);
        assert_eq!(done["cfg"]["llm"]["model"], "override");
        assert_eq!(done["secret_refs"]["token"], "k8s:secret/aura-mcp-secrets/aus-a#value");
        assert!(done.get("secrets").is_none());

        // 2) Intruder accesses private overlay -> acl_denied
        let req_intruder = json!({
            "tenant_id": tenant, "kind": "mcp", "name": "notion", "version": "1.0.0",
            "overlay_id": ov_id,
            "principal": {"id": "intruder", "tenant_id": tenant}
        });
        let mut denied_client = RecordingClient::with_rows(
            Some(fixture_source()),
            Some(fixture_overlay("private", "user-1", None)),
        );
        let denied = resolve_with_pg_client(&req_intruder, &mut denied_client).unwrap();
        assert_eq!(denied["type"], "control.resolve.error");
        assert_eq!(denied["error"], "acl_denied");

        // 3) Group overlay allows member, denies non-member
        let gid = "gggggggg-gggg-gggg-gggg-gggggggggggg";
        let mut grp_ok = RecordingClient::with_rows(
            Some(fixture_source()),
            Some(fixture_overlay("group", "admin", Some(gid))),
        );
        grp_ok.member_group_rows = vec![json!({"group_id": gid})];
        grp_ok.item_rows = vec![json!({"key": "timeout_seconds", "value": 99})];
        let ok_res = resolve_with_pg_client(&req_intruder, &mut grp_ok).unwrap();
        assert_eq!(ok_res["type"], "control.resolve.done");
        assert_eq!(ok_res["cfg"]["timeout_seconds"], 99);

        let mut grp_bad = RecordingClient::with_rows(
            Some(fixture_source()),
            Some(fixture_overlay("group", "admin", Some(gid))),
        );
        let bad_res = resolve_with_pg_client(&req_intruder, &mut grp_bad).unwrap();
        assert_eq!(bad_res["error"], "acl_denied");

        // 4) Missing overlay -> overlay_not_found
        let mut miss_ov = RecordingClient::with_rows(Some(fixture_source()), None);
        let not_found = resolve_with_pg_client(&req_owner, &mut miss_ov).unwrap();
        assert_eq!(not_found["error"], "overlay_not_found");
    }
}
