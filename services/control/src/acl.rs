//! Agent / MCP ACL evaluation (chat-identity-acl.md). Pure logic — Pooler wiring later.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;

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
}
