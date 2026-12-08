'use strict';

/**
 * control_favorites SoR helpers (chat-favorites.md).
 * Always scoped by tenant GUC + principal_id from header.
 */

const { withTenantTx } = require('./tenant-tx');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 */
async function listFavorites(client, tenantId, principalId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT source_meta_id::text AS source_meta_id, created_at
         FROM control_favorites
        WHERE tenant_id = $1::uuid AND principal_id = $2
        ORDER BY created_at DESC`,
      [tenantId, pid.value]
    );
    return res.rows || [];
  });
  return { status: 200, body: { favorites: rows } };
}

/**
 * Idempotent star. Source must exist in tenant and kind=agent.
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {string} sourceMetaId
 */
async function putFavorite(client, tenantId, principalId, sourceMetaId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  if (!sourceMetaId || !UUID_RE.test(sourceMetaId)) {
    return { status: 400, body: { error: 'source_meta_id_invalid' } };
  }
  try {
    const row = await withTenantTx(client, tenantId, async (c) => {
      const src = await c.query(
        `SELECT id::text AS id, kind FROM source_meta
          WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
        [tenantId, sourceMetaId]
      );
      const s = src.rows && src.rows[0];
      if (!s) {
        const err = new Error('source_not_found');
        err.code = 'SOURCE_NOT_FOUND';
        throw err;
      }
      if (s.kind !== 'agent') {
        const err = new Error('source_not_agent');
        err.code = 'SOURCE_NOT_AGENT';
        throw err;
      }
      const ins = await c.query(
        `INSERT INTO control_favorites (tenant_id, principal_id, source_meta_id)
         VALUES ($1::uuid, $2, $3::uuid)
         ON CONFLICT (principal_id, source_meta_id) DO NOTHING
         RETURNING source_meta_id::text AS source_meta_id, created_at`,
        [tenantId, pid.value, sourceMetaId]
      );
      if (ins.rows && ins.rows[0]) return ins.rows[0];
      return { source_meta_id: sourceMetaId, created_at: null };
    });
    return {
      status: 200,
      body: { favorite: true, source_meta_id: row.source_meta_id },
    };
  } catch (err) {
    if (err.code === 'SOURCE_NOT_FOUND') {
      return { status: 404, body: { error: 'source_not_found' } };
    }
    if (err.code === 'SOURCE_NOT_AGENT') {
      return { status: 400, body: { error: 'source_not_agent' } };
    }
    throw err;
  }
}

/**
 * @param {{ query: Function }} client
 * @param {string} tenantId
 * @param {string} principalId
 * @param {string} sourceMetaId
 */
async function deleteFavorite(client, tenantId, principalId, sourceMetaId) {
  const pid = requirePrincipal(principalId);
  if (pid.error) return pid.error;
  if (!sourceMetaId || !UUID_RE.test(sourceMetaId)) {
    return { status: 400, body: { error: 'source_meta_id_invalid' } };
  }
  await withTenantTx(client, tenantId, async (c) => {
    await c.query(
      `DELETE FROM control_favorites
        WHERE tenant_id = $1::uuid AND principal_id = $2 AND source_meta_id = $3::uuid`,
      [tenantId, pid.value, sourceMetaId]
    );
  });
  return {
    status: 200,
    body: { favorite: false, source_meta_id: sourceMetaId },
  };
}

function requirePrincipal(principalId) {
  const value = principalId != null ? String(principalId).trim() : '';
  if (!value) {
    return { error: { status: 400, body: { error: 'principal_id_required' } } };
  }
  return { value };
}

function principalFromHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  return (
    headers['x-aura-principal-id'] ||
    headers['X-Aura-Principal-Id'] ||
    null
  );
}

module.exports = {
  listFavorites,
  putFavorite,
  deleteFavorite,
  principalFromHeaders,
  UUID_RE,
};
