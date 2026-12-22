'use strict';

/**
 * Chat self-service helpers (chat-self-service.md).
 */

const { withTenantTx } = require('./tenant-tx');

function requirePrincipal(principalId) {
  const value = principalId != null ? String(principalId).trim() : '';
  if (!value) {
    return { error: { status: 400, body: { error: 'principal_id_required' } } };
  }
  return { value };
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 */
async function getMe(client, tenantId, principalId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const row = await withTenantTx(client, tenantId, async (c) => {
    const sel = await c.query(
      `SELECT principal_id, display_name, email
         FROM control_principals
        WHERE tenant_id = $1::uuid AND principal_id = $2
        LIMIT 1`,
      [tenantId, pid.value]
    );
    if (sel.rows && sel.rows[0]) return sel.rows[0];
    const ins = await c.query(
      `INSERT INTO control_principals (tenant_id, principal_id, display_name)
       VALUES ($1::uuid, $2, $2)
       ON CONFLICT (tenant_id, principal_id) DO UPDATE
         SET updated_at = now()
       RETURNING principal_id, display_name, email`,
      [tenantId, pid.value]
    );
    return ins.rows[0];
  });
  return { status: 200, body: { principal: row } };
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {object} body
 */
async function patchMe(client, tenantId, principalId, body) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const display_name =
    body && body.display_name != null ? String(body.display_name).trim() : '';
  if (!display_name) {
    return { status: 400, body: { error: 'display_name_required' } };
  }
  const row = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `INSERT INTO control_principals (tenant_id, principal_id, display_name)
       VALUES ($1::uuid, $2, $3)
       ON CONFLICT (tenant_id, principal_id) DO UPDATE
         SET display_name = EXCLUDED.display_name, updated_at = now()
       RETURNING principal_id, display_name, email`,
      [tenantId, pid.value, display_name]
    );
    await c.query(
      `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
       VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
      [tenantId, pid.value, 'principal.patch', 'control_principals', pid.value, null]
    );
    return res.rows[0];
  });
  return { status: 200, body: { principal: row } };
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 */
async function listMyGroups(client, tenantId, principalId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT g.id::text AS id, g.name
         FROM control_group_members m
         JOIN control_groups g ON g.id = m.group_id AND g.tenant_id = m.tenant_id
        WHERE m.tenant_id = $1::uuid AND m.principal_id = $2
        ORDER BY g.name`,
      [tenantId, pid.value]
    );
    return res.rows || [];
  });
  return { status: 200, body: { groups: rows } };
}

/**
 * Resolve owner principal for a source (ACL row then config).
 */
async function resolveOwner(c, tenantId, sourceId) {
  const acl = await c.query(
    `SELECT owner_principal FROM control_source_acl
      WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND resource_kind = 'agent'
      LIMIT 1`,
    [tenantId, sourceId]
  );
  if (acl.rows && acl.rows[0] && acl.rows[0].owner_principal) {
    return String(acl.rows[0].owner_principal);
  }
  const src = await c.query(
    `SELECT config FROM source_meta
      WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
    [tenantId, sourceId]
  );
  const row = src.rows && src.rows[0];
  if (!row) return null;
  let config = row.config;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch {
      config = {};
    }
  }
  if (config && typeof config === 'object') {
    const o = config.owner_principal_id || config.ownerPrincipalId;
    if (o) return String(o);
  }
  return null;
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {string} sourceId
 * @param {object} body
 */
async function setSourceVisibility(client, tenantId, principalId, sourceId, body) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const rawVis =
    body && body.visibility != null ? String(body.visibility).trim() : '';
  // Chat: private|group|tenant (+ public alias). global rejected.
  let visibility = rawVis;
  if (rawVis === 'public') visibility = 'tenant';
  if (rawVis === 'global') {
    return { status: 400, body: { error: 'visibility_global_forbidden' } };
  }
  if (!['group', 'private', 'tenant'].includes(visibility)) {
    return { status: 400, body: { error: 'visibility_invalid' } };
  }
  const groupId =
    body && body.group_id != null && String(body.group_id).trim()
      ? String(body.group_id).trim()
      : null;
  if (visibility === 'group' && !groupId) {
    return { status: 400, body: { error: 'group_id_required' } };
  }

  try {
    const out = await withTenantTx(client, tenantId, async (c) => {
      const src = await c.query(
        `SELECT id, kind, status, config FROM source_meta
          WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
        [tenantId, sourceId]
      );
      const row = src.rows && src.rows[0];
      if (!row) {
        const err = new Error('source_not_found');
        err.code = 'SOURCE_NOT_FOUND';
        throw err;
      }
      if (row.kind !== 'agent') {
        const err = new Error('source_not_agent');
        err.code = 'SOURCE_NOT_AGENT';
        throw err;
      }
      const owner = await resolveOwner(c, tenantId, sourceId);
      if (owner && owner !== pid.value) {
        const err = new Error('forbidden');
        err.code = 'FORBIDDEN';
        throw err;
      }
      let config = row.config;
      if (typeof config === 'string') {
        try {
          config = JSON.parse(config);
        } catch {
          config = {};
        }
      }
      if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
      config.visibility = visibility;
      config.owner_principal_id = owner || pid.value;

      await c.query(
        `UPDATE source_meta SET config = $3::jsonb
          WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [tenantId, sourceId, JSON.stringify(config)]
      );

      await c.query(
        `DELETE FROM control_source_acl
          WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND resource_kind = 'agent'`,
        [tenantId, sourceId]
      );
      await c.query(
        `INSERT INTO control_source_acl
           (tenant_id, source_meta_id, resource_kind, visibility, owner_principal, group_id)
         VALUES ($1::uuid, $2::uuid, 'agent', $3, $4, $5::uuid)`,
        [
          tenantId,
          sourceId,
          visibility,
          owner || pid.value,
          visibility === 'group' ? groupId : null,
        ]
      );
      await c.query(
        `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
         VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
        [
          tenantId,
          pid.value,
          'source.visibility',
          'source_meta',
          sourceId,
          visibility,
        ]
      );
      return {
        id: sourceId,
        visibility,
        owner_principal_id: owner || pid.value,
        group_id: visibility === 'group' ? groupId : null,
      };
    });
    return { status: 200, body: { source: out } };
  } catch (err) {
    if (err.code === 'SOURCE_NOT_FOUND') {
      return { status: 404, body: { error: 'source_not_found' } };
    }
    if (err.code === 'SOURCE_NOT_AGENT') {
      return { status: 400, body: { error: 'source_not_agent' } };
    }
    if (err.code === 'FORBIDDEN') {
      return { status: 403, body: { error: 'forbidden' } };
    }
    throw err;
  }
}

/**
 * Assert principal owns source when principal is present.
 * @returns {Promise<{ok:true}|{status:number,body:object}>}
 */
async function assertOwnerOrSkip(client, tenantId, principalId, sourceId) {
  if (!principalId) return { ok: true };
  const pid = String(principalId).trim();
  if (!pid) return { ok: true };
  return withTenantTx(client, tenantId, async (c) => {
    const src = await c.query(
      `SELECT id FROM source_meta WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, sourceId]
    );
    if (!src.rows || !src.rows[0]) {
      return { status: 404, body: { error: 'source_not_found' } };
    }
    const owner = await resolveOwner(c, tenantId, sourceId);
    if (owner && owner !== pid) {
      return { status: 403, body: { error: 'forbidden' } };
    }
    return { ok: true };
  });
}

/** Summarize config fields for list responses (no full config dump). */
function summarizeSourceForList(row) {
  if (!row || typeof row !== 'object') return row;
  let config = row.config;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch {
      config = {};
    }
  }
  const { config: _c, ...rest } = row;
  const out = { ...rest };
  if (config && typeof config === 'object') {
    const vis = config.visibility;
    if (
      vis === 'public' ||
      vis === 'group' ||
      vis === 'private' ||
      vis === 'tenant' ||
      vis === 'global'
    ) {
      out.visibility = vis === 'public' ? 'tenant' : vis;
    }
    const owner = config.owner_principal_id || config.ownerPrincipalId;
    if (typeof owner === 'string' && owner) out.owner_principal_id = owner;
    if (typeof config.goal === 'string') out.goal = config.goal;
    if (typeof config.display_name === 'string' && config.display_name.trim()) {
      out.display_name = config.display_name.trim();
    }
  }
  return out;
}

module.exports = {
  getMe,
  patchMe,
  listMyGroups,
  setSourceVisibility,
  assertOwnerOrSkip,
  resolveOwner,
  summarizeSourceForList,
  requirePrincipal,
};
