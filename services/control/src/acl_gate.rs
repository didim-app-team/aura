//! Resolve-time ACL gate (chat-identity-acl.md). Used by sqlx + RecordingClient paths.

use crate::acl::{
    agent_acl_from_config, agent_allowed, mcp_tool_allowed, tools_intersection, AgentAclRow,
    McpGrant, Visibility,
};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const SELECT_SOURCE_ACL_SQL: &str = "SELECT resource_kind, visibility, owner_principal, \
                group_id::text AS group_id, principal_id \
           FROM control_source_acl \
          WHERE source_meta_id = $1::uuid";

pub const SELECT_MEMBER_GROUPS_SQL: &str = "SELECT group_id::text AS group_id \
           FROM control_group_members \
          WHERE principal_id = $1";

/// All active MCP ACL rows with source name — filter in-process with membership.
pub const SELECT_MCP_ACL_WITH_NAME_SQL: &str = "SELECT s.name AS name, a.principal_id, \
                a.group_id::text AS group_id, a.visibility \
           FROM control_source_acl a \
           JOIN source_meta s ON s.id = a.source_meta_id \
          WHERE a.resource_kind = 'mcp' \
            AND s.kind = 'mcp' \
            AND s.status = 'active'";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AclDeny {
    Agent,
    Mcp,
}

impl AclDeny {
    pub fn as_error(&self) -> &'static str {
        match self {
            Self::Agent => "acl_denied",
            Self::Mcp => "acl_denied",
        }
    }
}

pub fn member_group_set(rows: &[Value]) -> HashSet<String> {
    rows.iter()
        .filter_map(|r| r.get("group_id").and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

pub fn agent_row_from_acl_rows(acl_rows: &[Value], source_config: &Value) -> AgentAclRow {
    for row in acl_rows {
        let kind = row.get("resource_kind").and_then(|v| v.as_str()).unwrap_or("");
        if kind != "agent" {
            continue;
        }
        let visibility = row
            .get("visibility")
            .and_then(|v| v.as_str())
            .and_then(Visibility::parse)
            .unwrap_or(Visibility::Private);
        return AgentAclRow {
            visibility,
            owner_principal: row
                .get("owner_principal")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
            group_id: row
                .get("group_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
        };
    }
    agent_acl_from_config(source_config)
}

pub fn mcp_grants_from_acl_rows(acl_rows: &[Value]) -> Vec<McpGrant> {
    acl_rows
        .iter()
        .filter(|r| r.get("resource_kind").and_then(|v| v.as_str()) == Some("mcp"))
        .map(|r| McpGrant {
            group_id: r
                .get("group_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
            principal_id: r
                .get("principal_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
            visibility: r
                .get("visibility")
                .and_then(|v| v.as_str())
                .and_then(Visibility::parse)
                .map(|v| v.normalize()),
        })
        .collect()
}

/// Build set of MCP source names the principal may use.
pub fn granted_mcp_names(
    principal_id: &str,
    member_groups: &HashSet<String>,
    mcp_acl_rows: &[Value],
) -> HashSet<String> {
    let mut out = HashSet::new();
    for row in mcp_acl_rows {
        let name = match row.get("name").and_then(|v| v.as_str()) {
            Some(n) if !n.is_empty() => n,
            _ => continue,
        };
        let grant = McpGrant {
            group_id: row
                .get("group_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
            principal_id: row
                .get("principal_id")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
            visibility: row
                .get("visibility")
                .and_then(|v| v.as_str())
                .and_then(Visibility::parse)
                .map(|v| v.normalize()),
        };
        if mcp_tool_allowed(principal_id, member_groups, &[grant], true) {
            out.insert(name.to_string());
        }
    }
    out
}

/// Enforce agent/mcp access. Returns Ok(maybe rewritten source cfg) or Err deny.
pub fn gate_source_access(
    enforce: bool,
    kind: &str,
    principal_id: Option<&str>,
    source: &Value,
    acl_rows: &[Value],
    member_groups: &HashSet<String>,
    granted_mcp_names: &HashSet<String>,
) -> Result<Value, AclDeny> {
    if !enforce {
        return Ok(source.clone());
    }
    let pid = principal_id.unwrap_or("").trim();
    if pid.is_empty() {
        return Err(AclDeny::Agent);
    }
    let config = source.get("config").cloned().unwrap_or_else(|| json!({}));

    if kind == "mcp" {
        let grants = mcp_grants_from_acl_rows(acl_rows);
        if !mcp_tool_allowed(pid, member_groups, &grants, true) {
            return Err(AclDeny::Mcp);
        }
        return Ok(source.clone());
    }

    // agent (and other kinds treated as agent visibility)
    let agent_acl = agent_row_from_acl_rows(acl_rows, &config);
    if !agent_allowed(pid, member_groups, &agent_acl, true) {
        return Err(AclDeny::Agent);
    }

    let mut out = source.clone();
    if let Some(tools) = config.get("tools").and_then(|t| t.as_array()) {
        if !tools.is_empty() {
            // Entries are MCP server names (legacy strings) or `{server, version, name?}` objects;
            // keep each entry's shape, drop those whose server is not granted.
            let cfg_servers: Vec<String> = tools.iter().filter_map(tool_server).collect();
            let granted: HashSet<String> =
                tools_intersection(&cfg_servers, granted_mcp_names).into_iter().collect();
            let filtered: Vec<Value> = tools
                .iter()
                .filter(|v| tool_server(v).is_some_and(|s| granted.contains(&s)))
                .cloned()
                .collect();
            if let Some(obj) = out.as_object_mut() {
                let mut cfg = config.clone();
                if let Some(c) = cfg.as_object_mut() {
                    c.insert("tools".into(), json!(filtered));
                }
                obj.insert("config".into(), cfg);
            }
        }
    }
    Ok(out)
}

/// MCP server name of one `cfg.tools` entry: a string, or an object's `server`.
fn tool_server(v: &Value) -> Option<String> {
    let s = match v {
        Value::String(s) => s.as_str(),
        Value::Object(o) => o.get("server").and_then(|x| x.as_str())?,
        _ => return None,
    };
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deny_private_other() {
        let source = json!({
            "id": "s1",
            "config": {"visibility": "private", "owner_principal_id": "owner"}
        });
        let err = gate_source_access(
            true,
            "agent",
            Some("other"),
            &source,
            &[],
            &HashSet::new(),
            &HashSet::new(),
        )
        .unwrap_err();
        assert_eq!(err, AclDeny::Agent);
    }

    #[test]
    fn allow_owner_and_filter_tools() {
        let source = json!({
            "id": "s1",
            "config": {
                "visibility": "private",
                "owner_principal_id": "owner",
                "tools": ["rag", "slack"]
            }
        });
        let mut granted = HashSet::new();
        granted.insert("rag".into());
        let out = gate_source_access(
            true,
            "agent",
            Some("owner"),
            &source,
            &[],
            &HashSet::new(),
            &granted,
        )
        .unwrap();
        assert_eq!(out["config"]["tools"], json!(["rag"]));
    }

    #[test]
    fn filter_object_tools_by_server() {
        let source = json!({
            "id": "s1",
            "config": {
                "visibility": "private",
                "owner_principal_id": "owner",
                "tools": [
                    {"server": "rag", "version": "1"},
                    {"server": "slack", "version": "1", "name": "post"},
                    {"server": "rag", "version": "1", "name": "search"},
                    {"name": "orphan"}
                ]
            }
        });
        let mut granted = HashSet::new();
        granted.insert("rag".into());
        let out = gate_source_access(
            true,
            "agent",
            Some("owner"),
            &source,
            &[],
            &HashSet::new(),
            &granted,
        )
        .unwrap();
        assert_eq!(
            out["config"]["tools"],
            json!([
                {"server": "rag", "version": "1"},
                {"server": "rag", "version": "1", "name": "search"}
            ])
        );
    }

    #[test]
    fn enforce_off_passthrough() {
        let source = json!({"id": "s1", "config": {"visibility": "private", "owner_principal_id": "x"}});
        let out = gate_source_access(
            false,
            "agent",
            Some("y"),
            &source,
            &[],
            &HashSet::new(),
            &HashSet::new(),
        )
        .unwrap();
        assert_eq!(out["id"], "s1");
    }
}
