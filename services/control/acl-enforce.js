'use strict';

/**
 * Admin HTTP ACL helpers (parity with services/control/src/acl.rs).
 * Contract: deploy/docs/chat-identity-acl.md
 */

const DEFAULT_PLATFORM_TENANT_ID = '00000000-0000-4000-a000-000000000001';

function enforceFromEnv(env = process.env) {
  const v = String(env.AURA_ACL_ENFORCE || '')
    .trim()
    .toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function platformTenantIdFromEnv(env = process.env) {
  const v = String(env.AURA_PLATFORM_TENANT_ID || '').trim();
  return v || DEFAULT_PLATFORM_TENANT_ID;
}

function parseVisibility(s) {
  if (s === 'public' || s === 'group' || s === 'private' || s === 'tenant' || s === 'global') {
    return s;
  }
  return null;
}

/** Wire `public` → stored `tenant`. */
function normalizeVisibility(s) {
  const v = parseVisibility(s);
  if (v === 'public') return 'tenant';
  return v;
}

function agentAllowed(principalId, memberGroupIds, acl, enforce) {
  if (!enforce) return true;
  const groups = memberGroupIds instanceof Set ? memberGroupIds : new Set(memberGroupIds || []);
  const vis = normalizeVisibility(acl.visibility) || acl.visibility;
  switch (vis) {
    case 'public':
    case 'tenant':
    case 'global':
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
    const vis = normalizeVisibility(g.visibility);
    if (
      (vis === 'tenant' || vis === 'global') &&
      !g.principal_id &&
      !g.group_id
    ) {
      return true;
    }
    if (g.principal_id && g.principal_id === principalId) return true;
    if (g.group_id && groups.has(g.group_id)) return true;
    return false;
  });
}

function agentAclFromConfig(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  return {
    visibility: normalizeVisibility(cfg.visibility) || 'tenant',
    owner_principal: cfg.owner_principal_id || cfg.owner || null,
    group_id: cfg.group_id || null,
  };
}

function agentAclFromRows(aclRows, config) {
  const agentRow = (aclRows || []).find((r) => r.resource_kind === 'agent');
  if (!agentRow) return agentAclFromConfig(config);
  return {
    visibility: normalizeVisibility(agentRow.visibility) || 'private',
    owner_principal: agentRow.owner_principal || null,
    group_id: agentRow.group_id || null,
  };
}

/** Platform catalog row eligible for cross-tenant merge (global only). */
function isPlatformCatalogRow(row, aclRows) {
  let config = row.config;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch {
      config = {};
    }
  }
  if (row.kind === 'mcp') {
    return (aclRows || []).some(
      (r) =>
        r.resource_kind === 'mcp' &&
        normalizeVisibility(r.visibility) === 'global' &&
        !r.principal_id &&
        !r.group_id
    );
  }
  const acl = agentAclFromRows(aclRows || [], config || {});
  return normalizeVisibility(acl.visibility) === 'global';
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
          visibility: r.visibility || null,
        }));
      return mcpToolAllowed(principalId, groups, grants, true);
    }
    const acl = agentAclFromRows(aclRows, config || {});
    return agentAllowed(principalId, groups, acl, true);
  });
}

function overlayAllowed(principalId, memberGroupIds, overlay) {
  if (!principalId || !overlay) return false;
  const groups = memberGroupIds instanceof Set ? memberGroupIds : new Set(memberGroupIds || []);
  const vis = normalizeVisibility(overlay.visibility || 'private');
  if (!vis) return false;
  switch (vis) {
    case 'public':
    case 'tenant':
    case 'global':
      return true;
    case 'private': {
      const owner = overlay.owner_principal || overlay.principal_id || null;
      return Boolean(owner && owner === principalId);
    }
    case 'group':
      return Boolean(overlay.group_id && groups.has(overlay.group_id));
    default:
      return false;
  }
}

module.exports = {
  DEFAULT_PLATFORM_TENANT_ID,
  enforceFromEnv,
  platformTenantIdFromEnv,
  parseVisibility,
  normalizeVisibility,
  agentAllowed,
  mcpToolAllowed,
  overlayAllowed,
  agentAclFromConfig,
  agentAclFromRows,
  isPlatformCatalogRow,
  filterSourcesForPrincipal,
};
