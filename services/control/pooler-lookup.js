'use strict';

/**
 * Pooler SELECT for aura.rpc.control.resolve (M6 · overlay_id + visibility + user_meta_items).
 * Contract: ARCHITECTURE §2.1 · §6.1 · deploy/docs/svc-control-resolve.md
 */

const { withTenantTx } = require('./tenant-tx');
const { overlayAllowed } = require('./acl-enforce');

const SELECT_USER_META_BY_ID_SQL = `SELECT id, tenant_id, source_meta_id, principal_id,
                visibility, owner_principal, group_id::text AS group_id, updated_at
           FROM user_meta
          WHERE tenant_id = $1::uuid
            AND id = $2::uuid
            AND source_meta_id = $3::uuid
          LIMIT 1`;

const SELECT_USER_META_ITEMS_SQL = `SELECT i.key, i.value, i.user_secret_id::text AS user_secret_id,
                i.secret_ref, s.k8s_name
           FROM user_meta_items i
           LEFT JOIN control_user_secrets s
             ON s.id = i.user_secret_id AND s.tenant_id = i.tenant_id
          WHERE i.tenant_id = $1::uuid
            AND i.overlay_id = $2::uuid`;

/**
 * @param {{ query: Function }} client
 * @returns {(req: object) => Promise<{source: object|null, user: object|null, items?: Array<object>, error?: string}>}
 */
function createPoolerLookup(client) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('client_required');
  }

  return async function lookup(req) {
    const tenantId = req.tenant_id;
    return withTenantTx(client, tenantId, async (c) => {
      const srcRes = await c.query(
        `SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri,
                checksum, sig_uri, config, runtime, status, ephemeral, inputs, secret_refs, created_at
           FROM source_meta
          WHERE tenant_id = $1::uuid
            AND kind = $2 AND name = $3 AND version = $4
            AND status = 'active'
          LIMIT 1`,
        [tenantId, req.kind, req.name, req.version]
      );
      const source = srcRes.rows && srcRes.rows[0] ? mapSource(srcRes.rows[0]) : null;
      if (!source) {
        return { source: null, user: null, items: [] };
      }

      const overlayId = typeof req.overlay_id === 'string' && req.overlay_id ? req.overlay_id : null;
      if (!overlayId) {
        return { source, user: null, items: [] };
      }

      const userRes = await c.query(SELECT_USER_META_BY_ID_SQL, [
        tenantId,
        overlayId,
        source.id,
      ]);
      const user = userRes.rows && userRes.rows[0] ? mapUser(userRes.rows[0]) : null;
      if (!user) {
        return { source, user: null, items: [], error: 'overlay_not_found' };
      }

      const principalId = (req.principal && req.principal.id) || '';
      let groups = new Set();
      if (user.visibility === 'group' && principalId) {
        const gRes = await c.query(
          `SELECT group_id::text AS group_id FROM control_group_members WHERE principal_id = $1`,
          [principalId]
        );
        groups = new Set((gRes.rows || []).map((r) => r.group_id).filter(Boolean));
      }
      if (!overlayAllowed(principalId, groups, user)) {
        return { source, user: null, items: [], error: 'acl_denied' };
      }

      const itemRes = await c.query(SELECT_USER_META_ITEMS_SQL, [tenantId, overlayId]);
      return { source, user, items: itemRes.rows || [] };
    });
  };
}

function mapSource(row) {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    kind: row.kind,
    name: row.name,
    version: row.version,
    entrypoint: row.entrypoint == null ? null : row.entrypoint,
    function: row.function == null ? null : row.function,
    bundle_uri: row.bundle_uri,
    checksum: row.checksum,
    sig_uri: row.sig_uri == null ? null : row.sig_uri,
    config: row.config || {},
    runtime: row.runtime || 'nodejs',
    status: row.status,
    ephemeral: row.ephemeral === true || row.ephemeral === 't',
    inputs: Array.isArray(row.inputs) ? row.inputs : null,
    secret_refs: row.secret_refs && typeof row.secret_refs === 'object' ? row.secret_refs : null,
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at),
  };
}

function mapUser(row) {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    source_meta_id: String(row.source_meta_id),
    principal_id: row.principal_id,
    visibility: row.visibility || 'private',
    owner_principal: row.owner_principal == null ? null : row.owner_principal,
    group_id: row.group_id == null ? null : String(row.group_id),
    updated_at:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : String(row.updated_at),
  };
}

module.exports = {
  SELECT_USER_META_BY_ID_SQL,
  SELECT_USER_META_ITEMS_SQL,
  createPoolerLookup,
  mapSource,
  mapUser,
};
