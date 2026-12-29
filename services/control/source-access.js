'use strict';

/**
 * What a Chat user may do with a source (chat-self-service.md «경계»): read what the ACL shows them, change
 * only agents they own, register only built-in agents. Operators are not checked here.
 * Every check returns null (allowed) or the refusing response.
 */

const { withTenantTx } = require('./tenant-tx');
const { enforceFromEnv, filterSourcesForPrincipal } = require('./acl-enforce');
const { resolveOwner, isEditDraft } = require('./self-service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = { status: 404, body: { error: 'source_not_found' } };
const FORBIDDEN = { status: 403, body: { error: 'forbidden' } };
const ADMIN_ONLY = { status: 403, body: { error: 'registration_admin_only' } };
const OWNER_KEYS = ['owner_principal_id', 'ownerPrincipalId', 'owner'];
const USER_VISIBILITIES = ['private', 'group', 'tenant', 'public'];

/** The platform's own agent: no uploaded file, no endpoint of its own. */
const isBuiltInAgent = (s) =>
  s.kind === 'agent' && s.runtime !== 'custom' && s.entrypoint === 'aura:createAgent';

async function loadSource(c, tenantId, sourceId) {
  const res = await c.query(
    `SELECT id::text AS id, kind, runtime, entrypoint, config FROM source_meta
      WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
    [tenantId, sourceId]
  );
  const row = res.rows && res.rows[0];
  // An MCP server belongs to the tenant (bundle-identity.md §2), whatever its config says.
  return row ? { row, owner: row.kind === 'agent' ? await resolveOwner(c, tenantId, sourceId) : null } : null;
}

/** Hidden and missing look the same. */
async function checkRead(client, tenantId, principalId, sourceId) {
  if (!UUID_RE.test(sourceId)) return NOT_FOUND;
  return withTenantTx(client, tenantId, async (c) => {
    const found = await loadSource(c, tenantId, sourceId);
    // A saved edit is read through its base version only (agent-versions.js).
    if (!found || isEditDraft(found.row)) return NOT_FOUND;
    if (found.owner && found.owner === principalId) return null;
    const acl = await c.query(
      `SELECT source_meta_id::text AS source_meta_id, resource_kind, visibility, owner_principal,
              group_id::text AS group_id, principal_id
         FROM control_source_acl WHERE source_meta_id = ANY($1::uuid[])`,
      [[found.row.id]]
    );
    const groups = await c.query(
      `SELECT group_id::text AS group_id FROM control_group_members WHERE principal_id = $1`,
      [principalId]
    );
    const visible = filterSourcesForPrincipal(
      [found.row],
      principalId,
      new Set((groups.rows || []).map((g) => g.group_id)),
      { [found.row.id]: acl.rows || [] },
      enforceFromEnv()
    );
    return visible.length ? null : NOT_FOUND;
  });
}

/** `isUser` false = an operator acting for `principalId`; they may also change a source without an owner. */
async function checkChange(client, tenantId, principalId, sourceId, { isUser, builtInOnly = false }) {
  if (!UUID_RE.test(sourceId)) return NOT_FOUND;
  return withTenantTx(client, tenantId, async (c) => {
    const found = await loadSource(c, tenantId, sourceId);
    if (!found) return NOT_FOUND;
    if (found.owner ? found.owner !== principalId : isUser) return FORBIDDEN;
    return builtInOnly && !isBuiltInAgent(found.row) ? ADMIN_ONLY : null;
  });
}

function checkUserRegistration(body, principalId) {
  if (!principalId) return FORBIDDEN;
  if (!isBuiltInAgent(body)) return ADMIN_ONLY;
  if (body.egress_hosts != null) return { status: 403, body: { error: 'egress_admin_only' } };
  const config = body.config && typeof body.config === 'object' ? body.config : {};
  if (OWNER_KEYS.some((k) => config[k] != null && config[k] !== principalId)) return FORBIDDEN;
  if (config.visibility === 'global') return { status: 400, body: { error: 'visibility_global_forbidden' } };
  if (config.visibility != null && !USER_VISIBILITIES.includes(config.visibility)) {
    return { status: 400, body: { error: 'visibility_invalid' } };
  }
  return null;
}

module.exports = { checkRead, checkChange, checkUserRegistration };
