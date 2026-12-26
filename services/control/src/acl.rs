//! Agent / MCP ACL evaluation (chat-identity-acl.md).
//! Live gate: `AURA_ACL_ENFORCE=1` · resolve/list · see [`crate::acl_gate`].

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::env;

/// Lab / default platform tenant UUID (chat-identity-acl.md).
pub const DEFAULT_PLATFORM_TENANT_ID: &str = "00000000-0000-4000-a000-000000000001";
/// Admin Evaluations Job principal (agent-observability-phoenix.md §7).
pub const EVAL_PRINCIPAL_ID: &str = "aura-eval";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    /// Alias wire value; treated as [`Visibility::Tenant`].
    Public,
    Group,
    Private,
    Tenant,
    Global,
}

impl Visibility {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "public" => Some(Self::Public),
            "group" => Some(Self::Group),
            "private" => Some(Self::Private),
            "tenant" => Some(Self::Tenant),
            "global" => Some(Self::Global),
            _ => None,
        }
    }

    /// Normalize `public` → `tenant` for storage.
    pub fn normalize(self) -> Self {
        match self {
            Self::Public => Self::Tenant,
            other => other,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Group => "group",
            Self::Private => "private",
            Self::Tenant => "tenant",
            Self::Global => "global",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentAclRow {
    pub visibility: Visibility,
    pub owner_principal: Option<String>,
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpGrant {
    pub group_id: Option<String>,
    pub principal_id: Option<String>,
    /// When set to Tenant/Global (and principal/group empty), whole-tenant or platform scope.
    pub visibility: Option<Visibility>,
}

/// `AURA_PLATFORM_TENANT_ID` or lab default.
pub fn platform_tenant_id_from_env() -> String {
    env::var("AURA_PLATFORM_TENANT_ID")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_PLATFORM_TENANT_ID.to_string())
}

/// Whether principal may see/invoke an agent.
pub fn agent_allowed(
    principal_id: &str,
    member_group_ids: &HashSet<String>,
    acl: &AgentAclRow,
    enforce: bool,
) -> bool {
    if !enforce {
        return true;
    }
    if principal_id == EVAL_PRINCIPAL_ID {
        return true;
    }
    match acl.visibility.normalize() {
        Visibility::Tenant | Visibility::Public | Visibility::Global => true,
        Visibility::Private => acl
            .owner_principal
            .as_deref()
            .is_some_and(|o| o == principal_id),
        Visibility::Group => acl
            .group_id
            .as_ref()
            .is_some_and(|g| member_group_ids.contains(g)),
    }
}

/// MCP tool allowed iff cfg allowlist name is granted to principal/groups/scope.
pub fn mcp_tool_allowed(
    principal_id: &str,
    member_group_ids: &HashSet<String>,
    grants: &[McpGrant],
    enforce: bool,
) -> bool {
    if !enforce {
        return true;
    }
    if grants.is_empty() {
        return false;
    }
    if principal_id == EVAL_PRINCIPAL_ID {
        return true;
    }
    grants.iter().any(|g| {
        if let Some(vis) = g.visibility.as_ref().map(|v| v.normalize()) {
            if matches!(vis, Visibility::Tenant | Visibility::Global)
                && g.principal_id.is_none()
                && g.group_id.is_none()
            {
                return true;
            }
        }
        if let Some(p) = g.principal_id.as_deref() {
            if p == principal_id {
                return true;
            }
        }
        if let Some(gid) = g.group_id.as_ref() {
            if member_group_ids.contains(gid) {
                return true;
            }
        }
        false
    })
}

/// Intersection: tool server must be in cfg allowlist AND mcp grants.
pub fn tools_intersection(cfg_servers: &[String], granted_servers: &HashSet<String>) -> Vec<String> {
    cfg_servers
        .iter()
        .filter(|s| granted_servers.contains(s.as_str()))
        .cloned()
        .collect()
}

/// `AURA_ACL_ENFORCE=1|true|yes|on` → enforce. Default off (lab).
pub fn enforce_from_env() -> bool {
    match env::var("AURA_ACL_ENFORCE") {
        Ok(v) => {
            let t = v.trim().to_ascii_lowercase();
            matches!(t.as_str(), "1" | "true" | "yes" | "on")
        }
        Err(_) => false,
    }
}

/// Cross-tenant platform catalog: agent must be `global`.
pub fn is_global_catalog_agent(acl: &AgentAclRow) -> bool {
    matches!(acl.visibility.normalize(), Visibility::Global)
}

/// Cross-tenant platform catalog: MCP needs a `global` scope grant.
pub fn is_global_catalog_mcp(grants: &[McpGrant]) -> bool {
    grants.iter().any(|g| {
        matches!(
            g.visibility.map(|v| v.normalize()),
            Some(Visibility::Global)
        ) && g.principal_id.is_none()
            && g.group_id.is_none()
    })
}

/// Fallback when no `control_source_acl` row: `config.visibility` (default tenant) + owner.
pub fn agent_acl_from_config(config: &serde_json::Value) -> AgentAclRow {
    let visibility = config
        .get("visibility")
        .and_then(|v| v.as_str())
        .and_then(Visibility::parse)
        .unwrap_or(Visibility::Tenant)
        .normalize();
    let owner = config
        .get("owner_principal_id")
        .or_else(|| config.get("owner"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let group_id = config
        .get("group_id")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    AgentAclRow {
        visibility,
        owner_principal: owner,
        group_id,
    }
}

/// Overlay (`user_meta`) access gate when `overlay_id` is requested at resolve time.
/// `private` checks `owner_principal` (fallback: `principal_id`); `group` checks `group_id`; `tenant` allows caller tenant.
pub fn overlay_allowed(
    principal_id: &str,
    member_group_ids: &HashSet<String>,
    overlay: &serde_json::Value,
) -> bool {
    if principal_id.is_empty() {
        return false;
    }
    let vis_raw = overlay
        .get("visibility")
        .and_then(|v| v.as_str())
        .unwrap_or("private");
    let Some(vis) = Visibility::parse(vis_raw).map(|v| v.normalize()) else {
        return false;
    };
    match vis {
        Visibility::Tenant | Visibility::Public | Visibility::Global => true,
        Visibility::Private => overlay
            .get("owner_principal")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| overlay.get("principal_id").and_then(|v| v.as_str()))
            .is_some_and(|owner| owner == principal_id),
        Visibility::Group => overlay
            .get("group_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .is_some_and(|gid| member_group_ids.contains(gid)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tenant_and_public_alias() {
        let acl = AgentAclRow {
            visibility: Visibility::Tenant,
            owner_principal: None,
            group_id: None,
        };
        assert!(agent_allowed("u1", &HashSet::new(), &acl, true));
        let pub_acl = AgentAclRow {
            visibility: Visibility::Public,
            owner_principal: None,
            group_id: None,
        };
        assert!(agent_allowed("u1", &HashSet::new(), &pub_acl, true));
        assert_eq!(Visibility::parse("public").unwrap().normalize(), Visibility::Tenant);
    }

    #[test]
    fn global_allows() {
        let acl = AgentAclRow {
            visibility: Visibility::Global,
            owner_principal: None,
            group_id: None,
        };
        assert!(agent_allowed("anyone", &HashSet::new(), &acl, true));
    }

    #[test]
    fn private_owner_only() {
        let acl = AgentAclRow {
            visibility: Visibility::Private,
            owner_principal: Some("owner".into()),
            group_id: None,
        };
        assert!(agent_allowed("owner", &HashSet::new(), &acl, true));
        assert!(!agent_allowed("other", &HashSet::new(), &acl, true));
    }

    #[test]
    fn group_membership() {
        let acl = AgentAclRow {
            visibility: Visibility::Group,
            owner_principal: None,
            group_id: Some("g1".into()),
        };
        let mut groups = HashSet::new();
        groups.insert("g1".into());
        assert!(agent_allowed("u", &groups, &acl, true));
        assert!(!agent_allowed("u", &HashSet::new(), &acl, true));
    }

    #[test]
    fn enforce_off_allows_all() {
        let acl = AgentAclRow {
            visibility: Visibility::Private,
            owner_principal: Some("x".into()),
            group_id: None,
        };
        assert!(agent_allowed("y", &HashSet::new(), &acl, false));
    }

    #[test]
    fn eval_principal_sees_private_agents_and_granted_mcp() {
        let private = AgentAclRow {
            visibility: Visibility::Private,
            owner_principal: Some("owner".into()),
            group_id: None,
        };
        assert!(agent_allowed(EVAL_PRINCIPAL_ID, &HashSet::new(), &private, true));
        assert!(!agent_allowed("other", &HashSet::new(), &private, true));
        let grants = vec![McpGrant {
            group_id: None,
            principal_id: Some("owner".into()),
            visibility: None,
        }];
        assert!(mcp_tool_allowed(EVAL_PRINCIPAL_ID, &HashSet::new(), &grants, true));
        assert!(!mcp_tool_allowed("other", &HashSet::new(), &grants, true));
        assert!(!mcp_tool_allowed(EVAL_PRINCIPAL_ID, &HashSet::new(), &[], true));
    }

    #[test]
    fn mcp_grant_principal_or_group() {
        let grants = vec![McpGrant {
            group_id: Some("g1".into()),
            principal_id: None,
            visibility: None,
        }];
        let mut groups = HashSet::new();
        groups.insert("g1".into());
        assert!(mcp_tool_allowed("u", &groups, &grants, true));
        assert!(!mcp_tool_allowed("u", &HashSet::new(), &grants, true));
    }

    #[test]
    fn mcp_grant_tenant_and_global_scope() {
        let tenant = vec![McpGrant {
            group_id: None,
            principal_id: None,
            visibility: Some(Visibility::Tenant),
        }];
        assert!(mcp_tool_allowed("u", &HashSet::new(), &tenant, true));
        let global = vec![McpGrant {
            group_id: None,
            principal_id: None,
            visibility: Some(Visibility::Global),
        }];
        assert!(mcp_tool_allowed("u", &HashSet::new(), &global, true));
        assert!(!mcp_tool_allowed("u", &HashSet::new(), &[], true));
    }

    #[test]
    fn tools_intersection_filters() {
        let cfg = vec!["rag".into(), "slack".into(), "cal".into()];
        let mut granted = HashSet::new();
        granted.insert("rag".into());
        granted.insert("cal".into());
        assert_eq!(
            tools_intersection(&cfg, &granted),
            vec!["rag".to_string(), "cal".to_string()]
        );
    }

    #[test]
    fn config_fallback_visibility() {
        let cfg = serde_json::json!({
            "visibility": "private",
            "owner_principal_id": "u1"
        });
        let acl = agent_acl_from_config(&cfg);
        assert_eq!(acl.visibility, Visibility::Private);
        assert_eq!(acl.owner_principal.as_deref(), Some("u1"));
        let pub_cfg = serde_json::json!({"visibility": "public"});
        assert_eq!(
            agent_acl_from_config(&pub_cfg).visibility,
            Visibility::Tenant
        );
    }

    #[test]
    fn platform_tenant_default() {
        assert_eq!(
            platform_tenant_id_from_env(),
            DEFAULT_PLATFORM_TENANT_ID
        );
    }
}
