'use strict';

/**
 * Pooler SELECT for aura.rpc.control.resolve (M6).
 * Contract: ARCHITECTURE §2.1 · §6.1 · deploy/docs/admin-ui.md
 */

const { withTenantTx } = require('./tenant-tx');
const { bindingsFromRows } = require('./resolve');
const overlays = require('./overlays');

/** Bindings of exactly this principal on this version; the secret owner is checked in SQL. */
const SELECT_OVERLAY_BINDINGS_SQL = `SELECT b.input_name, b.value, s.k8s_name
           FROM control_overlays o
           JOIN control_overlay_bindings b ON b.overlay_id = o.id
           LEFT JOIN control_user_secrets s
             ON s.id = b.user_secret_id AND s.tenant_id = b.tenant_id AND s.principal_id = b.secret_owner_id
          WHERE o.tenant_id = $1::uuid AND o.principal_id = $2 AND o.source_meta_id = $3::uuid`;

/** An agent that declares `cfg.tools` may reach only those MCP versions (overlay.md §2.4). */
function declaresTool(agent, mcp) {
  const tools = agent?.config?.tools;
  if (!Array.isArray(tools)) return true;
  return tools.some((t) => t && t.server === mcp.name && String(t.version || '1') === mcp.version);
}

/**
 * Overlay-mode lookup (overlay.md §4 Runtime). `req.principal` is the acting principal:
 * a delegated P(S, A) is authorized as S through A, and reads only its own overlay.
 * An agent resolve issues the principal its MCP calls run as (`tool_principal`).
 */
async function lookupOverlay(client, req) {
  const { findVisibleSource, findVisibleSourceById } = require('./inputs-admin');
  const tenantId = req.tenant_id;
  const principalId = req.principal?.id;
  if (!principalId) throw new Error('principal_required');
  const delegation = await withTenantTx(client, tenantId, (c) => overlays.findDelegation(c, principalId));
  if (delegation && req.kind !== 'mcp') throw new Error('delegation_cannot_run_agent');
  const subject = delegation ? delegation.on_behalf_of : principalId;
  const row = await findVisibleSource(client, tenantId, subject, req.kind, req.name, req.version);
  if (!row) return { source: null, user: null, bindings: null };
  const source = mapSource(row);
  if (delegation) {
    const agent = await findVisibleSourceById(client, tenantId, subject, delegation.via_source_meta_id);
    if (agent?.kind !== 'agent' || !declaresTool(agent, source)) throw new Error('delegation_denied');
  }
  const { rows } = await withTenantTx(client, tenantId, (c) =>
    c.query(SELECT_OVERLAY_BINDINGS_SQL, [tenantId, principalId, source.id]),
  );
  const bindings = Object.create(null);
  for (const r of rows) {
    const name = r.input_name;
    if (source.inputs?.find((i) => i.name === name)?.secret) {
      if (!r.k8s_name) throw new Error('secret_forbidden');
      const ref = bindingsFromRows([{ name, secret: true, user_editable: true }], [r])[name];
      bindings[name] = { ...ref, overlay: true };
    } else {
      if (r.value == null) throw new Error('invalid_binding');
      bindings[name] = { value: r.value, overlay: true };
      source.config = { ...source.config, [name]: r.value };
    }
  }
  const out = { source, user: null, bindings, overlay_mode: true };
  if (req.kind === 'agent') {
    const id = await withTenantTx(client, tenantId, (c) =>
      overlays.ensureDelegation(c, tenantId, principalId, source.id),
    );
    out.tool_principal = { id, tenant_id: tenantId };
  }
  return out;
}

const SELECT_INPUT_BINDINGS_SQL = `SELECT b.input_name, b.value, s.k8s_name
           FROM control_input_bindings b
           LEFT JOIN control_user_secrets s
             ON s.id = b.user_secret_id AND s.tenant_id = b.tenant_id AND s.principal_id = b.principal_id
          WHERE b.tenant_id = $1::uuid
            AND b.principal_id = $2
            AND b.source_meta_id = $3::uuid`;

/**
 * @param {{ query: Function }} client
 * @returns {(req: object) => Promise<{source: object|null, user: object|null}>}
 */
function createPoolerLookup(client) {
  if (!client || typeof client.query !== 'function') {
    throw new Error('client_required');
  }

  return async function lookup(req) {
    const tenantId = req.tenant_id;
    if (overlays.enabled(tenantId)) return lookupOverlay(client, req);
    return withTenantTx(client, tenantId, async (c) => {
      const srcRes = await c.query(
        `SELECT id, tenant_id, kind, name, version, entrypoint, function, bundle_uri,
                checksum, sig_uri, config, runtime, status, inputs, secret_refs, created_at
           FROM source_meta
          WHERE tenant_id = $1::uuid
            AND kind = $2 AND name = $3 AND version = $4
            AND status = 'active'
          LIMIT 1`,
        [tenantId, req.kind, req.name, req.version],
      );
      const source = srcRes.rows && srcRes.rows[0] ? mapSource(srcRes.rows[0]) : null;
      if (!source) {
        return { source: null, user: null, bindings: null };
      }

      const principalId = req.principal && req.principal.id;
      if (!principalId) {
        return { source, user: null, bindings: bindingsFromRows(source.inputs, []) };
      }

      let bindings = null;
      if (Array.isArray(source.inputs)) {
        const bRes = await c.query(SELECT_INPUT_BINDINGS_SQL, [tenantId, principalId, source.id]);
        bindings = bindingsFromRows(source.inputs, bRes.rows || []);
      }

      const userRes = await c.query(
        `SELECT id, tenant_id, source_meta_id, principal_id, config, secrets_ref, updated_at
           FROM user_meta
          WHERE tenant_id = $1::uuid
            AND source_meta_id = $2::uuid
            AND principal_id = $3
          LIMIT 1`,
        [tenantId, source.id, principalId],
      );
      const user = userRes.rows && userRes.rows[0] ? mapUser(userRes.rows[0]) : null;
      return { source, user, bindings };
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
    inputs: Array.isArray(row.inputs) ? row.inputs : null,
    secret_refs: row.secret_refs && typeof row.secret_refs === 'object' ? row.secret_refs : null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function mapUser(row) {
  return {
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    source_meta_id: String(row.source_meta_id),
    principal_id: row.principal_id,
    config: row.config || {},
    secrets_ref: row.secrets_ref == null ? null : row.secrets_ref,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

module.exports = {
  declaresTool,
  SELECT_INPUT_BINDINGS_SQL,
  createPoolerLookup,
  mapSource,
  mapUser,
};
