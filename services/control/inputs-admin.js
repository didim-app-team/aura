'use strict';

/**
 * Bundle inputs — personal secrets, bindings, pre-chat check, admin shared secrets.
 * Contract: deploy/docs/bundle-inputs-user-secrets.md §5.
 * Values live only in K8s Secrets (ns aura-mcp-secrets); PG keeps metadata + refs.
 */

const overlays = require('./overlays');
const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');
const {
  enforceFromEnv,
  filterSourcesForPrincipal,
  platformTenantIdFromEnv,
  isPlatformCatalogRow,
} = require('./acl-enforce');
const {
  validateInputValue,
  hasAdminValue,
  parseInputSecretRef,
} = require('./inputs-schema');

const SCOPE_LABEL = 'aura.secret/scope';
const TENANT_LABEL = 'aura.secret/tenant';
const PRINCIPAL_LABEL = 'aura.secret/principal-hash';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_VALUE_BYTES = 8 * 1024;
const KINDS = new Set(['agent', 'mcp']);

function principalHash(tenantId, principalId) {
  return crypto.createHash('sha256').update(`${tenantId}|${principalId}`).digest('hex').slice(0, 32);
}

/** Server-derived K8s name — clients never pick it. */
function personalSecretName(tenantId, principalId, id) {
  const h = crypto.createHash('sha256').update(`${tenantId}|${principalId}|${id}`).digest('hex');
  return `aus-${h.slice(0, 24)}`;
}

function bad(status, error, extra = {}) {
  return { status, body: { error, ...extra } };
}

function parseJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch (_) {
      return fallback;
    }
  }
  return v;
}

function requirePrincipal(principalId) {
  return typeof principalId === 'string' && principalId.length > 0;
}

async function insertAudit(c, { tenantId, actor, action, resourceType, resourceId }) {
  await c.query(
    `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
     VALUES ($1::uuid, $2, $3, $4, $5, NULL)`,
    [tenantId, actor, action, resourceType, resourceId]
  );
}

function checkName(name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (!n || n.length > 120) return null;
  return n;
}

function checkValue(value) {
  if (typeof value !== 'string' || value.length === 0) return 'value_required';
  if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) return 'value_too_large';
  return null;
}

// ─── Visible source lookup (own tenant + platform catalog, ACL aware) ─────────

async function loadAclRows(c, ids) {
  if (!ids.length) return {};
  const res = await c.query(
    `SELECT source_meta_id::text AS source_meta_id, resource_kind, visibility,
            owner_principal, group_id::text AS group_id, principal_id
       FROM control_source_acl
      WHERE source_meta_id = ANY($1::uuid[])`,
    [ids]
  );
  const out = {};
  for (const row of res.rows || []) {
    (out[row.source_meta_id] = out[row.source_meta_id] || []).push(row);
  }
  return out;
}

function mapSourceRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: String(row.id),
    tenant_id: String(row.tenant_id),
    config: parseJson(row.config, {}) || {},
    inputs: parseJson(row.inputs, null),
    secret_refs: parseJson(row.secret_refs, null),
  };
}

async function selectActiveById(c, tenantId, id) {
  const res = await c.query(
    `SELECT id, tenant_id, kind, name, version, status, config, inputs, secret_refs, created_at, entrypoint, ephemeral, runtime, function, bundle_uri, checksum, sig_uri
       FROM source_meta
      WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'active'
      LIMIT 1`,
    [tenantId, id]
  );
  return mapSourceRow(res.rows && res.rows[0]);
}

async function selectActive(c, tenantId, kind, name, version) {
  const res = await c.query(
    `SELECT id, tenant_id, kind, name, version, status, config, inputs, secret_refs, created_at, entrypoint, ephemeral, runtime, function, bundle_uri, checksum, sig_uri
       FROM source_meta
      WHERE tenant_id = $1::uuid AND kind = $2 AND name = $3 AND status = 'active'
        AND ($4::text IS NULL OR version = $4)
      ORDER BY created_at DESC
      LIMIT 1`,
    [tenantId, kind, name, version || null]
  );
  return mapSourceRow(res.rows && res.rows[0]);
}

async function principalGroups(c, principalId) {
  const mem = await c.query(
    `SELECT group_id::text AS group_id FROM control_group_members WHERE principal_id = $1`,
    [principalId]
  );
  return new Set((mem.rows || []).map((r) => r.group_id).filter(Boolean));
}

/**
 * One active version by `source_meta.id` the principal may use: caller tenant (ACL when
 * enforced), else a platform `global` row. Binding API key (bundle-inputs-user-secrets.md §5.1).
 */
async function findVisibleSourceById(client, tenantId, principalId, id) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const enforce = enforceFromEnv();
  const own = await withTenantTx(client, tenantId, async (c) => {
    const row = await selectActiveById(c, tenantId, id);
    if (!row) return null;
    if (!enforce) return row;
    const acl = await loadAclRows(c, [row.id]);
    const groups = await principalGroups(c, principalId);
    return filterSourcesForPrincipal([row], principalId, groups, acl, true).length ? row : null;
  });
  if (own) return own;
  const platformId = platformTenantIdFromEnv();
  if (String(platformId) === String(tenantId)) return null;
  return withTenantTx(client, platformId, async (c) => {
    const row = await selectActiveById(c, platformId, id);
    if (!row) return null;
    const acl = await loadAclRows(c, [row.id]);
    return isPlatformCatalogRow(row, acl[row.id] || []) ? row : null;
  });
}

/**
 * Active source the principal may use: caller tenant (ACL when enforced), else platform `global`.
 */
async function findVisibleSource(client, tenantId, principalId, kind, name, version) {
  const enforce = enforceFromEnv();
  const own = await withTenantTx(client, tenantId, async (c) => {
    const row = await selectActive(c, tenantId, kind, name, version);
    if (!row) return null;
    if (!enforce) return row;
    const acl = await loadAclRows(c, [row.id]);
    const groups = await principalGroups(c, principalId);
    return filterSourcesForPrincipal([row], principalId, groups, acl, true).length ? row : null;
  });
  if (own) return own;
  const platformId = platformTenantIdFromEnv();
  if (String(platformId) === String(tenantId)) return null;
  return withTenantTx(client, platformId, async (c) => {
    const row = await selectActive(c, platformId, kind, name, version);
    if (!row) return null;
    const acl = await loadAclRows(c, [row.id]);
    return isPlatformCatalogRow(row, acl[row.id] || []) ? row : null;
  });
}

// ─── Personal secrets (/v1/me/secrets) ────────────────────────────────────────

async function listMySecrets(client, tenantId, principalId) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const items = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id::text AS id, name, description, created_at, updated_at
         FROM control_user_secrets
        WHERE tenant_id = $1::uuid AND principal_id = $2
        ORDER BY name`,
      [tenantId, principalId]
    );
    const used = await c.query(
      `SELECT user_secret_id::text AS user_secret_id, source_meta_id::text AS source_meta_id,
              kind, source_name, input_name
         FROM control_input_bindings
        WHERE tenant_id = $1::uuid AND principal_id = $2 AND user_secret_id IS NOT NULL`,
      [tenantId, principalId]
    );
    if (overlays.enabled(tenantId)) {
      // Every overlay whose secret owner is me: my own and my delegated principals'.
      used.rows = (await c.query(
        `SELECT b.user_secret_id::text AS user_secret_id, o.source_meta_id::text AS source_meta_id, o.kind,
                coalesce(s.name, o.source_meta_id::text) AS source_name, b.input_name, a.name AS via_name
           FROM control_overlay_bindings b
           JOIN control_overlays o ON o.id = b.overlay_id
           LEFT JOIN source_meta s ON s.id = o.source_meta_id
           LEFT JOIN control_principal_delegations d ON d.principal_id = o.principal_id
           LEFT JOIN source_meta a ON a.id = d.via_source_meta_id
          WHERE b.tenant_id = $1::uuid AND b.secret_owner_id = $2 AND b.user_secret_id IS NOT NULL`,
        [tenantId, principalId]
      )).rows;
    }
    const byId = {};
    for (const u of used.rows || []) {
      (byId[u.user_secret_id] = byId[u.user_secret_id] || []).push({
        source_meta_id: u.source_meta_id,
        kind: u.kind,
        source_name: u.source_name,
        input_name: u.input_name,
        ...(u.via_name ? { via_name: u.via_name } : {}),
      });
    }
    return (res.rows || []).map((r) => ({ ...r, used_by: byId[r.id] || [] }));
  });
  const mode = overlays.enabled(tenantId);
  return { status: 200, body: { items: mode ? items.map((s) => ({ ...s, overlay_mode: true })) : items } };
}

async function createMySecret(client, store, tenantId, principalId, body) {
  if (!store) return bad(501, 'secrets_store_unavailable');
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const name = checkName(body && body.name);
  if (!name) return bad(400, 'name_invalid');
  const valueErr = checkValue(body && body.value);
  if (valueErr) return bad(400, valueErr);
  const description =
    typeof body.description === 'string' ? body.description.slice(0, 500) : null;

  const id = crypto.randomUUID();
  const k8sName = personalSecretName(tenantId, principalId, id);
  await store.upsert({
    name: k8sName,
    data: { value: body.value },
    merge: false,
    labels: {
      [SCOPE_LABEL]: 'personal',
      [TENANT_LABEL]: tenantId,
      [PRINCIPAL_LABEL]: principalHash(tenantId, principalId),
    },
  });
  try {
    const row = await withTenantTx(client, tenantId, async (c) => {
      const ins = await c.query(
        `INSERT INTO control_user_secrets (id, tenant_id, principal_id, name, description, k8s_name)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
         RETURNING id::text AS id, name, description, created_at, updated_at`,
        [id, tenantId, principalId, name, description, k8sName]
      );
      await insertAudit(c, {
        tenantId,
        actor: principalId,
        action: 'secret.personal.create',
        resourceType: 'control_user_secrets',
        resourceId: id,
      });
      return ins.rows[0];
    });
    return { status: 201, body: { secret: { ...row, used_by: [] } } };
  } catch (err) {
    await store.remove(k8sName).catch(() => {});
    if (err && err.code === '23505') return bad(409, 'secret_name_taken');
    throw err;
  }
}

async function loadMySecret(c, tenantId, principalId, id) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const res = await c.query(
    `SELECT id::text AS id, name, description, k8s_name, created_at, updated_at
       FROM control_user_secrets
      WHERE tenant_id = $1::uuid AND principal_id = $2 AND id = $3::uuid
      LIMIT 1`,
    [tenantId, principalId, id]
  );
  return (res.rows && res.rows[0]) || null;
}

async function updateMySecret(client, store, tenantId, principalId, id, body) {
  if (!store) return bad(501, 'secrets_store_unavailable');
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const b = body || {};
  const name = b.name === undefined ? undefined : checkName(b.name);
  if (name === null) return bad(400, 'name_invalid');
  if (b.value !== undefined) {
    const valueErr = checkValue(b.value);
    if (valueErr) return bad(400, valueErr);
  }
  try {
    return await withTenantTx(client, tenantId, async (c) => {
      const cur = await loadMySecret(c, tenantId, principalId, id);
      if (!cur) return bad(404, 'secret_not_found');
      if (b.value !== undefined) {
        await store.upsert({ name: cur.k8s_name, data: { value: b.value }, merge: false });
      }
      const upd = await c.query(
        `UPDATE control_user_secrets
            SET name = COALESCE($4, name),
                description = CASE WHEN $5::boolean THEN $6 ELSE description END,
                updated_at = now()
          WHERE tenant_id = $1::uuid AND principal_id = $2 AND id = $3::uuid
          RETURNING id::text AS id, name, description, created_at, updated_at`,
        [
          tenantId,
          principalId,
          id,
          name === undefined ? null : name,
          b.description !== undefined,
          typeof b.description === 'string' ? b.description.slice(0, 500) : null,
        ]
      );
      await insertAudit(c, {
        tenantId,
        actor: principalId,
        action: b.value !== undefined ? 'secret.personal.rotate' : 'secret.personal.update',
        resourceType: 'control_user_secrets',
        resourceId: id,
      });
      return { status: 200, body: { secret: upd.rows[0] } };
    });
  } catch (err) {
    if (err && err.code === '23505') return bad(409, 'secret_name_taken');
    throw err;
  }
}

async function deleteMySecret(client, store, tenantId, principalId, id, force) {
  if (!store) return bad(501, 'secrets_store_unavailable');
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const out = await withTenantTx(client, tenantId, async (c) => {
    const cur = await loadMySecret(c, tenantId, principalId, id);
    if (!cur) return { res: bad(404, 'secret_not_found') };
    const used = await c.query(
      `SELECT source_meta_id::text AS source_meta_id, kind, source_name, input_name
         FROM control_input_bindings
        WHERE tenant_id = $1::uuid AND principal_id = $2 AND user_secret_id = $3::uuid`,
      [tenantId, principalId, id]
    );
    const usedBy = used.rows || [];
    // Overlay references are never force-released, switched tenant or not (FK RESTRICT).
    const hasOverlays = (await c.query(
      `SELECT to_regclass('control_overlay_bindings') IS NOT NULL AS ok`
    )).rows[0]?.ok;
    if (hasOverlays) {
      const refs = await c.query(
        `SELECT overlay_id::text AS overlay_id, input_name FROM control_overlay_bindings
          WHERE tenant_id = $1::uuid AND secret_owner_id = $2 AND user_secret_id = $3::uuid`,
        [tenantId, principalId, id]
      );
      if (refs.rows.length) return { res: bad(409, 'secret_in_use', { used_by: [...usedBy, ...refs.rows] }) };
    }
    if (overlays.enabled(tenantId)) force = false;
    if (usedBy.length && !force) {
      return { res: bad(409, 'secret_in_use', { used_by: usedBy }) };
    }
    if (usedBy.length) {
      await c.query(
        `DELETE FROM control_input_bindings
          WHERE tenant_id = $1::uuid AND principal_id = $2 AND user_secret_id = $3::uuid`,
        [tenantId, principalId, id]
      );
    }
    await c.query(
      `DELETE FROM control_user_secrets
        WHERE tenant_id = $1::uuid AND principal_id = $2 AND id = $3::uuid`,
      [tenantId, principalId, id]
    );
    await insertAudit(c, {
      tenantId,
      actor: principalId,
      action: 'secret.personal.delete',
      resourceType: 'control_user_secrets',
      resourceId: id,
    });
    return { res: { status: 200, body: { deleted: true, unbound: usedBy } }, k8sName: cur.k8s_name };
  });
  if (out.k8sName) await store.remove(out.k8sName);
  return out.res;
}

// ─── Bindings (/v1/me/inputs/{source_id}) — keyed by source_meta.id, no carry-over ─

async function loadBindings(c, tenantId, principalId, sourceId) {
  const res = await c.query(
    `SELECT input_name, user_secret_id::text AS user_secret_id, value
       FROM control_input_bindings
      WHERE tenant_id = $1::uuid AND principal_id = $2 AND source_meta_id = $3::uuid`,
    [tenantId, principalId, sourceId]
  );
  const out = {};
  for (const r of res.rows || []) {
    out[r.input_name] = r.user_secret_id
      ? { user_secret_id: r.user_secret_id }
      : { value: parseJson(r.value, r.value) };
  }
  return out;
}

function editableView(src, bindings) {
  const inputs = Array.isArray(src.inputs) ? src.inputs : [];
  return inputs
    .filter((it) => it.user_editable === true)
    .map((it) => {
      const adminSet = hasAdminValue(it, src.config, src.secret_refs);
      const view = { ...it, admin_value_set: adminSet, binding: bindings[it.name] || null };
      if (!it.secret && adminSet) view.admin_value = src.config[it.name];
      return view;
    });
}

function sourceSummary(src) {
  return {
    id: src.id,
    kind: src.kind,
    name: src.name,
    version: src.version,
    catalog: src.tenant_id === platformTenantIdFromEnv() ? 'platform' : 'tenant',
  };
}

/** The agent version I act through, visible to me — the `?agent=` of the inputs API. */
async function viaAgent(client, tenantId, principalId, src, agentId) {
  if (src.kind !== 'mcp') return null;
  const agent = await findVisibleSourceById(client, tenantId, principalId, agentId);
  return agent?.kind === 'agent' ? agent : null;
}

async function getMyInputs(client, tenantId, principalId, sourceId, agentId) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const src = await findVisibleSourceById(client, tenantId, principalId, sourceId);
  if (!src || !KINDS.has(src.kind)) return bad(404, 'source_not_found');
  if (overlays.enabled(tenantId)) {
    const agent = agentId ? await viaAgent(client, tenantId, principalId, src, agentId) : null;
    if (agentId && !agent) return bad(403, 'invalid_agent');
    // MCP without an agent = creation spec only, never another agent's (or a draft's) values.
    const row = await withTenantTx(client, tenantId, async (c) => {
      const who = agent ? await overlays.delegatedPrincipal(c, tenantId, principalId, agent.id)
        : src.kind === 'agent' ? principalId : null;
      return who ? (await overlays.list(c, tenantId, src.id, who))[0] : null;
    });
    return { status: 200, body: { overlay_mode: true, revision: row?.revision ?? '0',
      source: sourceSummary(src), items: editableView(src, row?.bindings || {}) } };
  }
  const bindings = await withTenantTx(client, tenantId, (c) =>
    loadBindings(c, tenantId, principalId, src.id)
  );
  return {
    status: 200,
    body: { source: sourceSummary(src), items: editableView(src, bindings) },
  };
}

async function putMyInputs(client, tenantId, principalId, sourceId, body, agentId) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const want = body && body.bindings;
  if (!want || typeof want !== 'object' || Array.isArray(want)) return bad(400, 'bindings_required');
  const src = await findVisibleSourceById(client, tenantId, principalId, sourceId);
  if (!src || !KINDS.has(src.kind)) return bad(404, 'source_not_found');
  if (!Array.isArray(src.inputs)) return bad(400, 'inputs_not_declared');
  if (overlays.enabled(tenantId)) {
    // Users register values only for P(me, agent) — the principal I act as through that agent.
    const agent = agentId ? await viaAgent(client, tenantId, principalId, src, agentId) : null;
    if (!agent) return bad(agentId ? 403 : 400, agentId ? 'invalid_agent' : 'agent_required');
    const tools = agent.config.tools;
    if (agent.entrypoint === 'aura:createAgent' && (!Array.isArray(tools) ||
        !tools.some((t) => t.server === src.name && (t.version || '1') === src.version)))
      return bad(403, 'tool_not_selected');
    let delegated;
    try {
      delegated = await withTenantTx(client, tenantId, (c) =>
        overlays.ensureDelegation(c, tenantId, principalId, agent.id)
      );
    } catch (err) {
      if (['delegation_nested', 'invalid_principal'].includes(err.message)) return bad(400, err.message);
      throw err;
    }
    const result = await overlays.save(client, tenantId, delegated, src, body, null, { agent });
    if (result.status !== 200) return result;
    return getMyInputs(client, tenantId, principalId, sourceId, agent.id);
  }
  const items = new Map(src.inputs.map((it) => [it.name, it]));

  // Validate everything before writing anything.
  for (const [inputName, b] of Object.entries(want)) {
    const item = items.get(inputName);
    if (!item) return bad(400, 'input_unknown', { input: inputName });
    if (item.user_editable !== true) return bad(403, 'input_not_editable', { input: inputName });
    if (b === null) continue;
    if (typeof b !== 'object') return bad(400, 'input_value_invalid', { input: inputName });
    if (item.secret) {
      if (!UUID_RE.test(String(b.user_secret_id || ''))) {
        return bad(400, 'input_value_invalid', { input: inputName, detail: 'user_secret_id required' });
      }
    } else {
      if (!Object.prototype.hasOwnProperty.call(b, 'value')) {
        return bad(400, 'input_value_invalid', { input: inputName, detail: 'value required' });
      }
      try {
        validateInputValue(item, b.value);
      } catch (err) {
        return bad(400, 'input_value_invalid', { input: inputName, detail: err.detail });
      }
    }
  }

  const res = await withTenantTx(client, tenantId, async (c) => {
    // Ownership first, so a forbidden secret never leaves earlier rows written.
    const secretIds = {};
    for (const [inputName, b] of Object.entries(want)) {
      if (b === null || !items.get(inputName).secret) continue;
      const own = await loadMySecret(c, tenantId, principalId, b.user_secret_id);
      if (!own) return bad(403, 'secret_forbidden', { input: inputName });
      secretIds[inputName] = own.id;
    }
    for (const [inputName, b] of Object.entries(want)) {
      const item = items.get(inputName);
      if (b === null) {
        await c.query(
          `DELETE FROM control_input_bindings
            WHERE tenant_id = $1::uuid AND principal_id = $2
              AND source_meta_id = $3::uuid AND input_name = $4`,
          [tenantId, principalId, src.id, inputName]
        );
        await insertAudit(c, {
          tenantId,
          actor: principalId,
          action: 'input.binding.delete',
          resourceType: 'control_input_bindings',
          resourceId: `${src.id}/${inputName}`,
        });
        continue;
      }
      const secretId = item.secret ? secretIds[inputName] : null;
      const value = item.secret ? null : JSON.stringify(b.value);
      await c.query(
        `INSERT INTO control_input_bindings
           (tenant_id, principal_id, source_meta_id, kind, source_name, input_name, user_secret_id, value)
         VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7::uuid, $8::jsonb)
         ON CONFLICT (tenant_id, principal_id, source_meta_id, input_name)
         DO UPDATE SET user_secret_id = EXCLUDED.user_secret_id,
                       value = EXCLUDED.value,
                       updated_at = now()`,
        [tenantId, principalId, src.id, src.kind, src.name, inputName, secretId, value]
      );
      await insertAudit(c, {
        tenantId,
        actor: principalId,
        action: 'input.binding.upsert',
        resourceType: 'control_input_bindings',
        resourceId: `${src.id}/${inputName}`,
      });
    }
    return null;
  });
  if (res) return res;
  return getMyInputs(client, tenantId, principalId, src.id);
}

/** Required inputs the user can still fill, across the agent's MCP list (§6.4). */
async function checkMyInputs(client, tenantId, principalId, agentName, agentVersion) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  if (!agentName) return bad(400, 'agent_required');
  const agent = await findVisibleSource(client, tenantId, principalId, 'agent', agentName, agentVersion);
  if (!agent) return bad(404, 'source_not_found');
  const tools = Array.isArray(agent.config.tools) ? agent.config.tools : [];
  const servers = new Map();
  for (const t of tools) {
    if (t && typeof t.server === 'string' && t.server) servers.set(
      overlays.enabled(tenantId) ? JSON.stringify([t.server, t.version || '1']) : t.server,
      [t.server, t.version || (overlays.enabled(tenantId) ? '1' : null)]
    );
  }
  // MCP calls of this agent run as P(me, agent): check that principal's overlays.
  const delegated = overlays.enabled(tenantId)
    ? await withTenantTx(client, tenantId, (c) => overlays.delegatedPrincipal(c, tenantId, principalId, agent.id))
    : null;
  const missing = [];
  for (const [server, version] of servers.values()) {
    const src = await findVisibleSource(client, tenantId, principalId, 'mcp', server, version);
    if (!src && overlays.enabled(tenantId)) return bad(403,'mcp_unavailable');
    if (!src || !Array.isArray(src.inputs)) continue;
    const bindings = await withTenantTx(client, tenantId, (c) =>
      overlays.enabled(tenantId)
        ? (delegated ? overlays.list(c, tenantId, src.id, delegated) : Promise.resolve([])).then(([o]) => o?.bindings || {})
        : loadBindings(c, tenantId, principalId, src.id)
    );
    for (const it of src.inputs) {
      if (!it.required) continue;
      if (it.user_editable !== true) {
        if (overlays.enabled(tenantId) && !bindings[it.name] && !hasAdminValue(it,src.config,src.secret_refs))
          return bad(403,'admin_setup_required');
        continue;
      }
      if (bindings[it.name] || hasAdminValue(it, src.config, src.secret_refs)) continue;
      missing.push({
        server,
        version: src.version,
        source_id: src.id,
        ...(overlays.enabled(tenantId) ? { agent_source_id: agent.id } : {}),
        input: it.name,
        label: it.label || it.name,
      });
    }
  }
  return { status: 200, body: { missing } };
}

// ─── Admin shared secrets (scope=shared in aura-mcp-secrets) ─────────────────

async function listSharedSecrets(store, tenantId) {
  if (!store) return bad(501, 'secrets_store_unavailable');
  const items = await store.list({ labels: { [SCOPE_LABEL]: 'shared', [TENANT_LABEL]: tenantId } });
  return { status: 200, body: { items } };
}

/** Same-name shared Secret of another tenant (or any personal one) must not be overwritten. */
async function assertSharedWritable(store, tenantId, name) {
  const meta = await store.meta(name);
  if (!meta) return null;
  const labels = meta.labels || {};
  if (labels[SCOPE_LABEL] !== 'shared' || labels[TENANT_LABEL] !== tenantId) {
    return bad(403, 'secret_forbidden');
  }
  return null;
}

/** `secret_refs` on registration may point only at this tenant's shared Secrets. */
async function verifySharedRefs(store, tenantId, secretRefs) {
  for (const [input, ref] of Object.entries(secretRefs || {})) {
    const parsed = parseInputSecretRef(ref);
    if (!parsed) return bad(400, 'secrets_ref_unsupported', { input });
    if (parsed.namespace !== (store && store.namespace)) continue; // legacy default-ns mount refs
    const meta = await store.meta(parsed.name);
    if (!meta) return bad(400, 'secret_ref_missing', { input });
    const labels = meta.labels || {};
    if (labels[SCOPE_LABEL] !== 'shared' || labels[TENANT_LABEL] !== tenantId) {
      return bad(403, 'secret_forbidden', { input });
    }
    if (!meta.keys.includes(parsed.key)) return bad(400, 'secret_ref_key_missing', { input });
  }
  return null;
}

function sharedLabels(tenantId) {
  return { [SCOPE_LABEL]: 'shared', [TENANT_LABEL]: tenantId };
}

module.exports = {
  SCOPE_LABEL,
  TENANT_LABEL,
  PRINCIPAL_LABEL,
  principalHash,
  personalSecretName,
  findVisibleSource,
  findVisibleSourceById,
  listMySecrets,
  createMySecret,
  updateMySecret,
  deleteMySecret,
  getMyInputs,
  putMyInputs,
  checkMyInputs,
  listSharedSecrets,
  assertSharedWritable,
  verifySharedRefs,
  sharedLabels,
};
