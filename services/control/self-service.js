'use strict';

/**
 * Chat self-service helpers (chat-self-service.md).
 */

const { withTenantTx } = require('./tenant-tx');
const { agentAclFromRows } = require('./acl-enforce');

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
 * @param {{ isUser?: boolean }} [opts] a source without an owner is changed by operators only
 */
async function setSourceVisibility(client, tenantId, principalId, sourceId, body, { isUser = true } = {}) {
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
      if (owner ? owner !== pid.value : isUser) {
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
      if (isEditDraft({ config })) {
        const err = new Error('edit_draft');
        err.code = 'EDIT_DRAFT';
        throw err;
      }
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
    if (err.code === 'EDIT_DRAFT') {
      return { status: 409, body: { error: 'edit_draft' } };
    }
    if (err.code === 'FORBIDDEN') {
      return { status: 403, body: { error: 'forbidden' } };
    }
    throw err;
  }
}

/** Display-only agent icons = file stems in services/chat-ui/src/assets/icons/agent/card. */
const AGENT_ICONS = new Set([
  'calendar', 'chart', 'default', 'docu', 'edit', 'email', 'file',
  'folder', 'hr', 'news', 'presentaion', 'report', 'search',
]);
const SOURCE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseConfig(v) {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v && typeof v === 'object' ? v : null;
}

const replacedIds = (config) =>
  Array.isArray(config && config.replaces)
    ? config.replaces.filter((id) => typeof id === 'string' && SOURCE_ID_RE.test(id))
    : [];
const nonEmpty = (v) => {
  const x = parseConfig(v);
  return Boolean(x && Object.keys(x).length);
};
const refuse = (status, error) => ({ error: { status, body: { error } } });

/** `inherit_from` request shape (chat-self-service.md «게시 후 아이콘 변경»). */
function checkInheritRequest(body, principalId) {
  const config = parseConfig(body.config) || {};
  if (
    !principalId ||
    typeof body.inherit_from !== 'string' ||
    !SOURCE_ID_RE.test(body.inherit_from) ||
    body.kind !== 'agent' ||
    body.entrypoint !== 'aura:createAgent' ||
    body.runtime === 'custom' ||
    body.ephemeral === true ||
    body.inputs != null ||
    body.secret_refs != null ||
    body.egress_hosts != null
  ) {
    return refuse(400, 'inherit_invalid').error;
  }
  if (body.inherit_change != null) return null; // checked by agent-versions.js
  return AGENT_ICONS.has(config.icon) ? null : refuse(400, 'icon_invalid').error;
}

/** One writer per lineage at a time, until the transaction ends. */
async function lockLineage(c, tenantId, name) {
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${tenantId}|agent|${name}`]);
}

const LINEAGE_SQL = `SELECT id::text AS id, kind, name, version, runtime, entrypoint, status, ephemeral, config,
              inputs, secret_refs, egress_hosts, created_at
         FROM source_meta WHERE tenant_id = $1::uuid AND kind = $2 AND name = $3`;
const lineageRows = async (c, tenantId, name) => (await c.query(LINEAGE_SQL, [tenantId, 'agent', name])).rows || [];
const wasDeployed = (r) => (r.status === 'active' || r.status === 'retired') && r.ephemeral !== true && !isEditDraft(r);
const isSuperseded = (rows, id) =>
  (rows || []).some((p) => wasDeployed(p) && replacedIds(parseConfig(p.config)).includes(String(id)));
const isEditDraft = (row) => {
  const config = parseConfig(row && row.config);
  return Boolean(config && typeof config.edit_of === 'string');
};

/** Why a published version cannot be carried to a new one, or its access. */
async function replaceability(c, tenantId, row) {
  if (row.entrypoint !== 'aura:createAgent' || row.runtime === 'custom') return { reason: 'unsupported_kind' };
  const stored = parseConfig(row.config) || {};
  const acl = await c.query(
    `SELECT resource_kind, visibility, owner_principal, group_id::text AS group_id
       FROM control_source_acl
      WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND resource_kind = 'agent'`,
    [tenantId, String(row.id)]
  );
  const overlays = await c.query(
    `SELECT id FROM user_meta WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid LIMIT 1`,
    [tenantId, String(row.id)]
  );
  const { visibility } = agentAclFromRows(acl.rows || [], stored);
  if (visibility === 'global') return { reason: 'global' };
  if (nonEmpty(row.inputs) || nonEmpty(row.secret_refs) || nonEmpty(row.egress_hosts) || (overlays.rows || []).length) {
    return { reason: 'admin_settings' };
  }
  return { visibility };
}

/**
 * Inside the INSERT transaction: the config of the version that replaces `fromId`.
 * Only `icon` and `replaces` differ from the stored one.
 */
async function inheritedConfig(c, tenantId, { fromId, principalId, name, runtime, icon, prior }) {
  const res = await c.query(
    `SELECT id::text AS id, kind, name, runtime, entrypoint, status, ephemeral, config, inputs, secret_refs, egress_hosts
       FROM source_meta WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
    [tenantId, fromId]
  );
  const row = res.rows && res.rows[0];
  if (!row || row.kind !== 'agent' || row.name !== name || isEditDraft(row)) return refuse(404, 'source_not_found');
  if ((await resolveOwner(c, tenantId, fromId)) !== principalId) return refuse(403, 'forbidden');
  const id = String(row.id);
  if (wasDeployed(row) && isSuperseded(prior, id)) return refuse(409, 'inherit_superseded');
  if (row.status !== 'active' || row.ephemeral === true) return refuse(409, 'inherit_not_published');
  if (row.runtime !== runtime) return refuse(409, 'inherit_unsupported');
  if ((await replaceability(c, tenantId, row)).reason) return refuse(409, 'inherit_unsupported');
  const { restored_from: _r, ...stored } = parseConfig(row.config) || {};
  return { config: { ...stored, icon, replaces: [...replacedIds(stored), id] } };
}

/** Access and favorites are keyed by version id; carry them to the replacing version. */
async function inheritVersionState(c, tenantId, fromId, toId) {
  await c.query(
    `INSERT INTO control_source_acl (tenant_id, source_meta_id, resource_kind, visibility, owner_principal, group_id, principal_id)
     SELECT tenant_id, $3::uuid, resource_kind, visibility, owner_principal, group_id, principal_id
       FROM control_source_acl
      WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND resource_kind = 'agent'`,
    [tenantId, fromId, toId]
  );
  await c.query(
    `INSERT INTO control_favorites (tenant_id, principal_id, source_meta_id, created_at)
     SELECT tenant_id, principal_id, $3::uuid, created_at
       FROM control_favorites
      WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid`,
    [tenantId, fromId, toId]
  );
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
    if (row.kind === 'agent') {
      if (AGENT_ICONS.has(config.icon)) out.icon = config.icon;
      const replaces = replacedIds(config);
      if (replaces.length) out.replaces = replaces;
    }
  }
  return out;
}

module.exports = {
  getMe,
  patchMe,
  listMyGroups,
  setSourceVisibility,
  resolveOwner,
  summarizeSourceForList,
  requirePrincipal,
  checkInheritRequest,
  inheritedConfig,
  inheritVersionState,
  AGENT_ICONS,
  SOURCE_ID_RE,
  parseConfig,
  replacedIds,
  lockLineage,
  lineageRows,
  wasDeployed,
  isSuperseded,
  isEditDraft,
  replaceability,
};
