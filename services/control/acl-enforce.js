'use strict';

/**
 * Admin HTTP ACL helpers (parity with services/control/src/acl.rs).
 * Contract: deploy/docs/chat-identity-acl.md
 */

function enforceFromEnv(env = process.env) {
  const v = String(env.AURA_ACL_ENFORCE || '')
    .trim()
    .toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function parseVisibility(s) {
  if (s === 'public' || s === 'group' || s === 'private') return s;
  return null;
}

function agentAllowed(principalId, memberGroupIds, acl, enforce) {
  if (!enforce) return true;
  const groups = memberGroupIds instanceof Set ? memberGroupIds : new Set(memberGroupIds || []);
  switch (acl.visibility) {
    case 'public':
      return true;
    case 'private':
      return Boolean(acl.owner_principal && acl.owner_principal === principalId);
    case 'group':
      return Boolean(acl.group_id && groups.has(acl.group_id));
    default:
      return false;
  }
}

function mcpToolAllowed(principalId, memberGroupIds, grants, enforce) {
  if (!enforce) return true;
  if (!grants || grants.length === 0) return false;
  const groups = memberGroupIds instanceof Set ? memberGroupIds : new Set(memberGroupIds || []);
  return grants.some((g) => {
    if (g.principal_id && g.principal_id === principalId) return true;
    if (g.group_id && groups.has(g.group_id)) return true;
    return false;
  });
}

function agentAclFromConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  return {
    visibility: parseVisibility(cfg.visibility) || 'public',
    owner_principal: cfg.owner_principal_id || cfg.owner || null,
    group_id: cfg.group_id || null,
  };
}

function agentAclFromRows(aclRows, config) {
  const agentRow = (aclRows || []).find((r) => r.resource_kind === 'agent');
  if (!agentRow) return agentAclFromConfig(config);
  return {
    visibility: parseVisibility(agentRow.visibility) || 'private',
    owner_principal: agentRow.owner_principal || null,
    group_id: agentRow.group_id || null,
  };
}

/**
 * Filter source_meta rows for Chat list when enforce + principal set.
 * Ops without principal → no filter.
 */
function filterSourcesForPrincipal(rows, principalId, memberGroupIds, aclBySourceId, enforce) {
  if (!enforce || !principalId) return rows;
  const groups = memberGroupIds instanceof Set ? memberGroupIds : new Set(memberGroupIds || []);
  return (rows || []).filter((row) => {
    const aclRows = (aclBySourceId && aclBySourceId[row.id]) || [];
    let config = row.config;
    if (typeof config === 'string') {
      try {
        config = JSON.parse(config);
      } catch {
        config = {};
      }
    }
    if (row.kind === 'mcp') {
      const grants = aclRows
        .filter((r) => r.resource_kind === 'mcp')
        .map((r) => ({
          group_id: r.group_id || null,
          principal_id: r.principal_id || null,
        }));
      return mcpToolAllowed(principalId, groups, grants, true);
    }
    const acl = agentAclFromRows(aclRows, config || {});
    return agentAllowed(principalId, groups, acl, true);
  });
}

module.exports = {
  enforceFromEnv,
  agentAllowed,
  mcpToolAllowed,
  agentAclFromConfig,
  agentAclFromRows,
  filterSourcesForPrincipal,
};
