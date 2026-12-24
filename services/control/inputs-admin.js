'use strict';

/**
 * Bundle inputs — personal secrets, overlay items (`user_meta` + `user_meta_items`),
 * pre-chat check, admin shared secrets.
 * Contract: deploy/docs/bundle-inputs-user-secrets.md §5 · §9.
 * Values live only in K8s Secrets (ns aura-mcp-secrets); PG keeps metadata + refs.
 */

const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');
const {
  enforceFromEnv,
  filterSourcesForPrincipal,
  platformTenantIdFromEnv,
  isPlatformCatalogRow,
  overlayAllowed,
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
    `SELECT id, tenant_id, kind, name, version, status, config, inputs, secret_refs, created_at
       FROM source_meta
      WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'active'
      LIMIT 1`,
    [tenantId, id]
  );
  return mapSourceRow(res.rows && res.rows[0]);
}

async function selectActive(c, tenantId, kind, name, version) {
  const res = await c.query(
    `SELECT id, tenant_id, kind, name, version, status, config, inputs, secret_refs, created_at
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
      `SELECT i.user_secret_id::text AS user_secret_id,
              i.overlay_id::text AS overlay_id,
              u.source_meta_id::text AS source_meta_id,
              m.kind, m.name AS source_name,
              u.principal_id,
              i.key
         FROM user_meta_items i
         JOIN user_meta u ON u.id = i.overlay_id
         JOIN source_meta m ON m.id = u.source_meta_id
         JOIN control_user_secrets s ON s.id = i.user_secret_id
        WHERE i.tenant_id = $1::uuid AND s.principal_id = $2`,
      [tenantId, principalId]
    );
    const byId = {};
    for (const u of used.rows || []) {
      (byId[u.user_secret_id] = byId[u.user_secret_id] || []).push({
        overlay_id: u.overlay_id,
        source_meta_id: u.source_meta_id,
        kind: u.kind,
        source_name: u.source_name,
        principal_id: u.principal_id,
        key: u.key,
      });
    }
    return (res.rows || []).map((r) => ({ ...r, used_by: byId[r.id] || [] }));
  });
  return { status: 200, body: { items } };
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
  // Row first, value second: stopping in between leaves a row its owner can see, never a value nobody can find.
  try {
    await withTenantTx(client, tenantId, (c) =>
      c.query(
        `INSERT INTO control_user_secrets (id, tenant_id, principal_id, name, description, k8s_name)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)`,
        [id, tenantId, principalId, name, description, k8sName]
      )
    );
  } catch (err) {
    if (err && err.code === '23505') return bad(409, 'secret_name_taken');
    throw err;
  }
  try {
    return await withTenantTx(client, tenantId, async (c) => {
      const cur = await loadMySecret(c, tenantId, principalId, id);
      if (!cur) return bad(404, 'secret_not_found');
      await store.upsert({
        name: k8sName,
        data: { value: body.value },
        merge: false,
        labels: personalLabels(tenantId, principalId),
      });
      await insertAudit(c, {
        tenantId,
        actor: principalId,
        action: 'secret.personal.create',
        resourceType: 'control_user_secrets',
        resourceId: id,
      });
      const { k8s_name: _k8sName, ...secret } = cur;
      return { status: 201, body: { secret: { ...secret, used_by: [] } } };
    });
  } catch (err) {
    // The value may have been stored despite the error. If it cannot be removed, the row stays with it.
    await withTenantTx(client, tenantId, async (c) => {
      if (!(await loadMySecret(c, tenantId, principalId, id))) return;
      await store.remove(k8sName);
      await deleteSecretRow(c, tenantId, principalId, id);
    }).catch(() => {});
    throw err;
  }
}

function personalLabels(tenantId, principalId) {
  return {
    [SCOPE_LABEL]: 'personal',
    [TENANT_LABEL]: tenantId,
    [PRINCIPAL_LABEL]: principalHash(tenantId, principalId),
  };
}

async function deleteSecretRow(c, tenantId, principalId, id) {
  await c.query(
    `DELETE FROM control_user_secrets
      WHERE tenant_id = $1::uuid AND principal_id = $2 AND id = $3::uuid`,
    [tenantId, principalId, id]
  );
}

/** Locked: a value written while compliance.erase deletes the row would be left behind in K8s. */
async function loadMySecret(c, tenantId, principalId, id) {
  if (!UUID_RE.test(String(id || ''))) return null;
  const res = await c.query(
    `SELECT id::text AS id, name, description, k8s_name, created_at, updated_at
       FROM control_user_secrets
      WHERE tenant_id = $1::uuid AND principal_id = $2 AND id = $3::uuid
      LIMIT 1
      FOR UPDATE`,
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
        await store.upsert({
          name: cur.k8s_name,
          data: { value: b.value },
          merge: false,
          labels: personalLabels(tenantId, principalId),
        });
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
  return withTenantTx(client, tenantId, async (c) => {
    const cur = await loadMySecret(c, tenantId, principalId, id);
    if (!cur) return bad(404, 'secret_not_found');
    const used = await c.query(
      `SELECT i.user_secret_id::text AS user_secret_id,
              i.overlay_id::text AS overlay_id,
              u.source_meta_id::text AS source_meta_id,
              m.kind, m.name AS source_name,
              u.principal_id,
              i.key
         FROM user_meta_items i
         JOIN user_meta u ON u.id = i.overlay_id
         JOIN source_meta m ON m.id = u.source_meta_id
        WHERE i.tenant_id = $1::uuid AND i.user_secret_id = $2::uuid`,
      [tenantId, id]
    );
    const usedBy = used.rows || [];
    if (usedBy.length && !force) {
      return bad(409, 'secret_in_use', { used_by: usedBy });
    }
    // Value first: if this fails the row stays, so the owner can delete again.
    await store.remove(cur.k8s_name);
    if (usedBy.length) {
      await c.query(
        `DELETE FROM user_meta_items
          WHERE tenant_id = $1::uuid AND user_secret_id = $2::uuid`,
        [tenantId, id]
      );
    }
    await deleteSecretRow(c, tenantId, principalId, id);
    await insertAudit(c, {
      tenantId,
      actor: principalId,
      action: 'secret.personal.delete',
      resourceType: 'control_user_secrets',
      resourceId: id,
    });
    return { status: 200, body: { deleted: true, unbound: usedBy } };
  });
}

// ─── Personal overlay items (/v1/me/inputs/{source_id}) — keyed by source_meta.id ─

async function loadOverlayItemsById(c, tenantId, overlayId) {
  const res = await c.query(
    `SELECT key, value, user_secret_id::text AS user_secret_id, secret_ref
       FROM user_meta_items
      WHERE tenant_id = $1::uuid AND overlay_id = $2::uuid`,
    [tenantId, overlayId]
  );
  const out = {};
  for (const r of res.rows || []) {
    if (r.user_secret_id) out[r.key] = { user_secret_id: r.user_secret_id };
    else if (r.secret_ref) out[r.key] = { secret_ref: r.secret_ref };
    else out[r.key] = { value: parseJson(r.value, r.value) };
  }
  return out;
}

async function loadPersonalOverlay(c, tenantId, principalId, sourceId) {
  const ovRes = await c.query(
    `SELECT id::text AS id, visibility, owner_principal, group_id::text AS group_id
       FROM user_meta
      WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND principal_id = $3
      LIMIT 1`,
    [tenantId, sourceId, principalId]
  );
  const ov = ovRes.rows && ovRes.rows[0];
  if (!ov) return { overlayId: null, items: {} };
  const items = await loadOverlayItemsById(c, tenantId, ov.id);
  return { overlayId: ov.id, items };
}

function editableView(src, itemValues) {
  const inputs = Array.isArray(src.inputs) ? src.inputs : [];
  return inputs
    .filter((it) => it.user_editable === true)
    .map((it) => {
      const adminSet = hasAdminValue(it, src.config, src.secret_refs);
      const view = { ...it, admin_value_set: adminSet, binding: itemValues[it.name] || null };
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

async function getMyInputs(client, tenantId, principalId, sourceId) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const src = await findVisibleSourceById(client, tenantId, principalId, sourceId);
  if (!src || !KINDS.has(src.kind)) return bad(404, 'source_not_found');
  const { overlayId, items } = await withTenantTx(client, tenantId, (c) =>
    loadPersonalOverlay(c, tenantId, principalId, src.id)
  );
  return {
    status: 200,
    body: { source: sourceSummary(src), overlay_id: overlayId, items: editableView(src, items) },
  };
}

async function putMyInputs(client, tenantId, principalId, sourceId, body) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  const want = body && (body.items || body.bindings);
  if (!want || typeof want !== 'object' || Array.isArray(want)) return bad(400, 'items_required');
  const src = await findVisibleSourceById(client, tenantId, principalId, sourceId);
  if (!src || !KINDS.has(src.kind)) return bad(404, 'source_not_found');
  if (!Array.isArray(src.inputs)) return bad(400, 'inputs_not_declared');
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

    const entries = Object.entries(want);
    if (!entries.length) return null;

    const ovIns = await c.query(
      `INSERT INTO user_meta (tenant_id, source_meta_id, principal_id, visibility, owner_principal)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5)
       ON CONFLICT (source_meta_id, principal_id)
       DO UPDATE SET updated_at = now()
       RETURNING id::text AS id`,
      [tenantId, src.id, principalId, 'private', principalId]
    );
    const overlayId = ovIns.rows[0].id;

    for (const [inputName, b] of entries) {
      const item = items.get(inputName);
      if (b === null) {
        await c.query(
          `DELETE FROM user_meta_items
            WHERE tenant_id = $1::uuid AND overlay_id = $2::uuid AND key = $3`,
          [tenantId, overlayId, inputName]
        );
        await insertAudit(c, {
          tenantId,
          actor: principalId,
          action: 'overlay.item.delete',
          resourceType: 'user_meta_items',
          resourceId: `${overlayId}/${inputName}`,
        });
        continue;
      }
      const secretId = item.secret ? secretIds[inputName] : null;
      const value = item.secret ? null : JSON.stringify(b.value);
      await c.query(
        `INSERT INTO user_meta_items
           (tenant_id, overlay_id, key, value, user_secret_id, secret_ref)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5::uuid, $6)
         ON CONFLICT (overlay_id, key)
         DO UPDATE SET value = EXCLUDED.value,
                       user_secret_id = EXCLUDED.user_secret_id,
                       secret_ref = EXCLUDED.secret_ref,
                       updated_at = now()`,
        [tenantId, overlayId, inputName, value, secretId, null]
      );
      await insertAudit(c, {
        tenantId,
        actor: principalId,
        action: 'overlay.item.upsert',
        resourceType: 'user_meta_items',
        resourceId: `${overlayId}/${inputName}`,
      });
    }
    return null;
  });
  if (res) return res;
  return getMyInputs(client, tenantId, principalId, src.id);
}

/** Required inputs across the agent's MCP list (§6.4 · §9: overlay_id optional per tool). */
async function checkMyInputs(client, tenantId, principalId, agentName, agentVersion) {
  if (!requirePrincipal(principalId)) return bad(400, 'principal_required');
  if (!agentName) return bad(400, 'agent_required');
  const agent = await findVisibleSource(client, tenantId, principalId, 'agent', agentName, agentVersion);
  if (!agent) return bad(404, 'source_not_found');
  const tools = Array.isArray(agent.config.tools) ? agent.config.tools : [];
  const entries = new Map();
  for (const t of tools) {
    if (t && typeof t.server === 'string' && t.server) {
      const overlayId = typeof t.overlay_id === 'string' && t.overlay_id ? t.overlay_id : null;
      entries.set(`${t.server}|${t.version || ''}|${overlayId || ''}`, {
        server: t.server,
        version: t.version || null,
        overlayId,
      });
    }
  }
  const missing = [];
  for (const { server, version, overlayId } of entries.values()) {
    const src = await findVisibleSource(client, tenantId, principalId, 'mcp', server, version);
    if (!src || !Array.isArray(src.inputs)) continue;
    let overlayItems = {};
    if (overlayId && UUID_RE.test(overlayId)) {
      overlayItems = await withTenantTx(client, tenantId, async (c) => {
        const ovRes = await c.query(
          `SELECT id::text AS id, principal_id, visibility, owner_principal, group_id::text AS group_id
             FROM user_meta
            WHERE tenant_id = $1::uuid AND id = $2::uuid AND source_meta_id = $3::uuid
            LIMIT 1`,
          [tenantId, overlayId, src.id]
        );
        const ov = ovRes.rows && ovRes.rows[0];
        if (!ov) return {};
        const gRes = await c.query(
          `SELECT group_id::text AS group_id
             FROM control_group_members
            WHERE tenant_id = $1::uuid AND principal_id = $2`,
          [tenantId, principalId]
        );
        const groups = (gRes.rows || []).map((r) => r.group_id);
        if (!overlayAllowed(principalId, groups, ov)) return {};
        return loadOverlayItemsById(c, tenantId, overlayId);
      });
    }
    for (const it of src.inputs) {
      if (!it.required || it.user_editable !== true) continue;
      if (overlayItems[it.name] || hasAdminValue(it, src.config, src.secret_refs)) continue;
      missing.push({
        server,
        version: src.version,
        source_id: src.id,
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
