//! Agent / MCP ACL evaluation (chat-identity-acl.md).
//! Live gate: `AURA_ACL_ENFORCE=1` · resolve/list · see [`crate::acl_gate`].

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::env;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    Public,
    Group,
    Private,
}

impl Visibility {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "public" => Some(Self::Public),
            "group" => Some(Self::Group),
            "private" => Some(Self::Private),
            _ => None,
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
    match acl.visibility {
        Visibility::Public => true,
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

/// MCP tool allowed iff cfg allowlist name is granted to principal/groups.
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
    grants.iter().any(|g| {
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

/// Fallback when no `control_source_acl` row: `config.visibility` (default public) + owner.
pub fn agent_acl_from_config(config: &serde_json::Value) -> AgentAclRow {
    let visibility = config
        .get("visibility")
        .and_then(|v| v.as_str())
        .and_then(Visibility::parse)
        .unwrap_or(Visibility::Public);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_always() {
        let acl = AgentAclRow {
            visibility: Visibility::Public,
            owner_principal: None,
            group_id: None,
        };
        assert!(agent_allowed("u1", &HashSet::new(), &acl, true));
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
    fn mcp_grant_principal_or_group() {
        let grants = vec![McpGrant {
            group_id: Some("g1".into()),
            principal_id: None,
        }];
        let mut groups = HashSet::new();
        groups.insert("g1".into());
        assert!(mcp_tool_allowed("u", &groups, &grants, true));
        assert!(!mcp_tool_allowed("u", &HashSet::new(), &grants, true));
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
    }
}
