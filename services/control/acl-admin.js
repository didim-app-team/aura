'use strict';

/**
 * Admin ACL CRUD helpers (admin-acl-crud.md).
 */

const { withTenantTx } = require('./tenant-tx');
const { isDelegatedId } = require('./overlays');
const {
  normalizeVisibility,
  platformTenantIdFromEnv,
} = require('./acl-enforce');

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertGlobalOnPlatform(tenantId, visibility) {
  if (visibility !== 'global') return;
  if (String(tenantId) !== platformTenantIdFromEnv()) {
    const err = new Error('global_platform_only');
    err.code = 'GLOBAL_PLATFORM';
    throw err;
  }
}

async function audit(c, tenantId, actor, action, resource_type, resource_id, reason) {
  await c.query(
    `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
     VALUES ($1::uuid, $2, $3, $4, $5, $6)`,
    [tenantId, actor, action, resource_type, resource_id, reason || null]
  );
}

async function listPrincipals(client, tenantId) {
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT principal_id, display_name, email
         FROM control_principals
        WHERE tenant_id = $1::uuid
        ORDER BY display_name, principal_id`,
      [tenantId]
    );
    return res.rows || [];
  });
  return { status: 200, body: { principals: rows } };
}

async function upsertPrincipal(client, tenantId, actor, body) {
  const principal_id =
    body && body.principal_id != null ? String(body.principal_id).trim() : '';
  if (!principal_id) {
    return { status: 400, body: { error: 'principal_id_required' } };
  }
  const display_name =
    body && body.display_name != null && String(body.display_name).trim()
      ? String(body.display_name).trim()
      : principal_id;
  const email =
    body && body.email != null && String(body.email).trim()
      ? String(body.email).trim()
      : null;
  const row = await withTenantTx(client, tenantId, async (c) => {
    if (await isDelegatedId(c, principal_id)) return null;
    const res = await c.query(
      `INSERT INTO control_principals (tenant_id, principal_id, display_name, email)
       VALUES ($1::uuid, $2, $3, $4)
       ON CONFLICT (tenant_id, principal_id) DO UPDATE
         SET display_name = EXCLUDED.display_name,
             email = COALESCE(EXCLUDED.email, control_principals.email),
             updated_at = now()
       RETURNING principal_id, display_name, email`,
      [tenantId, principal_id, display_name, email]
    );
    await audit(
      c,
      tenantId,
      actor,
      'principal.upsert',
      'control_principals',
      principal_id,
      null
    );
    return res.rows[0];
  });
  if (!row) return { status: 409, body: { error: 'principal_reserved' } };
  return { status: 200, body: { principal: row } };
}

async function patchPrincipal(client, tenantId, actor, principalId, body) {
  const pid = principalId != null ? String(principalId).trim() : '';
  if (!pid) return { status: 400, body: { error: 'principal_id_required' } };
  const display_name =
    body && body.display_name != null ? String(body.display_name).trim() : null;
  const email =
    body && Object.prototype.hasOwnProperty.call(body, 'email')
      ? body.email == null || String(body.email).trim() === ''
        ? null
        : String(body.email).trim()
      : undefined;
  if (display_name === null && email === undefined) {
    return { status: 400, body: { error: 'patch_fields_required' } };
  }
  try {
    const row = await withTenantTx(client, tenantId, async (c) => {
      const sets = [];
      const params = [tenantId, pid];
      if (display_name != null && display_name !== '') {
        params.push(display_name);
        sets.push(`display_name = $${params.length}`);
      }
      if (email !== undefined) {
        params.push(email);
        sets.push(`email = $${params.length}`);
      }
      sets.push('updated_at = now()');
      const res = await c.query(
        `UPDATE control_principals SET ${sets.join(', ')}
          WHERE tenant_id = $1::uuid AND principal_id = $2
        RETURNING principal_id, display_name, email`,
        params
      );
      if (!res.rows || !res.rows[0]) {
        const err = new Error('not_found');
        err.code = 'NOT_FOUND';
        throw err;
      }
      await audit(
        c,
        tenantId,
        actor,
        'principal.patch',
        'control_principals',
        pid,
        null
      );
      return res.rows[0];
    });
    return { status: 200, body: { principal: row } };
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return { status: 404, body: { error: 'principal_not_found' } };
    }
    throw err;
  }
}

async function listGroups(client, tenantId) {
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id::text AS id, name
         FROM control_groups
        WHERE tenant_id = $1::uuid
        ORDER BY name`,
      [tenantId]
    );
    return res.rows || [];
  });
  return { status: 200, body: { groups: rows } };
}

async function createGroup(client, tenantId, actor, body) {
  const name = body && body.name != null ? String(body.name).trim() : '';
  if (!name) return { status: 400, body: { error: 'name_required' } };
  try {
    const row = await withTenantTx(client, tenantId, async (c) => {
      const res = await c.query(
        `INSERT INTO control_groups (tenant_id, name)
         VALUES ($1::uuid, $2)
         RETURNING id::text AS id, name`,
        [tenantId, name]
      );
      const g = res.rows[0];
      await audit(c, tenantId, actor, 'group.create', 'control_groups', g.id, name);
      return g;
    });
    return { status: 201, body: { group: row } };
  } catch (err) {
    if (err && (err.code === '23505' || /unique|duplicate/i.test(String(err.message || '')))) {
      return { status: 409, body: { error: 'group_exists' } };
    }
    throw err;
  }
}

async function deleteGroup(client, tenantId, actor, groupId) {
  if (!groupId || !UUID_RE.test(groupId)) {
    return { status: 400, body: { error: 'group_id_invalid' } };
  }
  const deleted = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `DELETE FROM control_groups
        WHERE tenant_id = $1::uuid AND id = $2::uuid
      RETURNING id::text AS id`,
      [tenantId, groupId]
    );
    if (!res.rows || !res.rows[0]) return null;
    await audit(c, tenantId, actor, 'group.delete', 'control_groups', groupId, null);
    return res.rows[0];
  });
  if (!deleted) return { status: 404, body: { error: 'group_not_found' } };
  return { status: 200, body: { deleted: true, id: deleted.id } };
}

async function listGroupMembers(client, tenantId, groupId) {
  if (!groupId || !UUID_RE.test(groupId)) {
    return { status: 400, body: { error: 'group_id_invalid' } };
  }
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const g = await c.query(
      `SELECT id FROM control_groups WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
      [tenantId, groupId]
    );
    if (!g.rows || !g.rows[0]) {
      const err = new Error('not_found');
      err.code = 'NOT_FOUND';
      throw err;
    }
    const res = await c.query(
      `SELECT principal_id
         FROM control_group_members
        WHERE tenant_id = $1::uuid AND group_id = $2::uuid
        ORDER BY principal_id`,
      [tenantId, groupId]
    );
    return res.rows || [];
  }).catch((err) => {
    if (err.code === 'NOT_FOUND') return null;
    throw err;
  });
  if (rows === null) return { status: 404, body: { error: 'group_not_found' } };
  return { status: 200, body: { members: rows } };
}

async function putGroupMember(client, tenantId, actor, groupId, principalId) {
  if (!groupId || !UUID_RE.test(groupId)) {
    return { status: 400, body: { error: 'group_id_invalid' } };
  }
  const pid = principalId != null ? String(principalId).trim() : '';
  if (!pid) return { status: 400, body: { error: 'principal_id_required' } };
  try {
    await withTenantTx(client, tenantId, async (c) => {
      const g = await c.query(
        `SELECT id FROM control_groups WHERE tenant_id = $1::uuid AND id = $2::uuid LIMIT 1`,
        [tenantId, groupId]
      );
      if (!g.rows || !g.rows[0]) {
        const err = new Error('not_found');
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (await isDelegatedId(c, pid)) {
        const err = new Error('principal_reserved');
        err.code = 'RESERVED';
        throw err;
      }
      await c.query(
        `INSERT INTO control_principals (tenant_id, principal_id, display_name)
         VALUES ($1::uuid, $2, $2)
         ON CONFLICT (tenant_id, principal_id) DO NOTHING`,
        [tenantId, pid]
      );
      await c.query(
        `INSERT INTO control_group_members (tenant_id, group_id, principal_id)
         VALUES ($1::uuid, $2::uuid, $3)
         ON CONFLICT (group_id, principal_id) DO NOTHING`,
        [tenantId, groupId, pid]
      );
      await audit(
        c,
        tenantId,
        actor,
        'group.member.put',
        'control_group_members',
        `${groupId}:${pid}`,
        null
      );
    });
    return { status: 200, body: { member: { principal_id: pid, group_id: groupId } } };
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return { status: 404, body: { error: 'group_not_found' } };
    }
    if (err.code === 'RESERVED') return { status: 409, body: { error: 'principal_reserved' } };
    throw err;
  }
}

async function deleteGroupMember(client, tenantId, actor, groupId, principalId) {
  if (!groupId || !UUID_RE.test(groupId)) {
    return { status: 400, body: { error: 'group_id_invalid' } };
  }
  const pid = principalId != null ? String(principalId).trim() : '';
  if (!pid) return { status: 400, body: { error: 'principal_id_required' } };
  const deleted = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `DELETE FROM control_group_members
        WHERE tenant_id = $1::uuid AND group_id = $2::uuid AND principal_id = $3
      RETURNING principal_id`,
      [tenantId, groupId, pid]
    );
    if (!res.rows || !res.rows[0]) return null;
    await audit(
      c,
      tenantId,
      actor,
      'group.member.delete',
      'control_group_members',
      `${groupId}:${pid}`,
      null
    );
    return res.rows[0];
  });
  if (!deleted) return { status: 404, body: { error: 'member_not_found' } };
  return { status: 200, body: { deleted: true } };
}

async function loadSourceKind(c, tenantId, sourceId) {
  const res = await c.query(
    `SELECT id::text AS id, kind, status
       FROM source_meta
      WHERE tenant_id = $1::uuid AND id = $2::uuid
      LIMIT 1`,
    [tenantId, sourceId]
  );
  return res.rows && res.rows[0] ? res.rows[0] : null;
}

async function getSourceAcl(client, tenantId, sourceId) {
  if (!sourceId || !UUID_RE.test(sourceId)) {
    return { status: 400, body: { error: 'source_id_invalid' } };
  }
  try {
    const out = await withTenantTx(client, tenantId, async (c) => {
      const src = await loadSourceKind(c, tenantId, sourceId);
      if (!src) {
        const err = new Error('not_found');
        err.code = 'NOT_FOUND';
        throw err;
      }
      const res = await c.query(
        `SELECT id::text AS id, resource_kind, visibility, owner_principal,
                group_id::text AS group_id, principal_id
           FROM control_source_acl
          WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid
          ORDER BY created_at`,
        [tenantId, sourceId]
      );
      const rows = res.rows || [];
      if (src.kind === 'agent') {
        const row = rows.find((r) => r.resource_kind === 'agent') || null;
        return {
          source_id: sourceId,
          kind: 'agent',
          visibility: row ? row.visibility : null,
          owner_principal: row ? row.owner_principal : null,
          group_id: row ? row.group_id : null,
          acl_id: row ? row.id : null,
        };
      }
      return {
        source_id: sourceId,
        kind: 'mcp',
        grants: rows
          .filter((r) => r.resource_kind === 'mcp')
          .map((r) => ({
            id: r.id,
            principal_id: r.principal_id || null,
            group_id: r.group_id || null,
            visibility: r.visibility || null,
          })),
      };
    });
    return { status: 200, body: { acl: out } };
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return { status: 404, body: { error: 'source_not_found' } };
    }
    throw err;
  }
}

async function putSourceAcl(client, tenantId, actor, sourceId, body) {
  if (!sourceId || !UUID_RE.test(sourceId)) {
    return { status: 400, body: { error: 'source_id_invalid' } };
  }
  try {
    const out = await withTenantTx(client, tenantId, async (c) => {
      const src = await loadSourceKind(c, tenantId, sourceId);
      if (!src) {
        const err = new Error('not_found');
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (src.kind === 'agent') {
        const rawVis =
          body && body.visibility != null ? String(body.visibility).trim() : '';
        const visibility = normalizeVisibility(rawVis);
        if (!visibility || !['group', 'private', 'tenant', 'global'].includes(visibility)) {
          const err = new Error('visibility_invalid');
          err.code = 'VISIBILITY';
          throw err;
        }
        assertGlobalOnPlatform(tenantId, visibility);
        const owner =
          body && body.owner_principal != null && String(body.owner_principal).trim()
            ? String(body.owner_principal).trim()
            : null;
        const groupId =
          body && body.group_id != null && String(body.group_id).trim()
            ? String(body.group_id).trim()
            : null;
        if (visibility === 'group' && !groupId) {
          const err = new Error('group_id_required');
          err.code = 'GROUP_REQUIRED';
          throw err;
        }
        await c.query(
          `DELETE FROM control_source_acl
            WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND resource_kind = 'agent'`,
          [tenantId, sourceId]
        );
        const ins = await c.query(
          `INSERT INTO control_source_acl
             (tenant_id, source_meta_id, resource_kind, visibility, owner_principal, group_id)
           VALUES ($1::uuid, $2::uuid, 'agent', $3, $4, $5::uuid)
           RETURNING id::text AS id, visibility, owner_principal, group_id::text AS group_id`,
          [
            tenantId,
            sourceId,
            visibility,
            owner,
            visibility === 'group' ? groupId : null,
          ]
        );
        const cfg = await c.query(
          `SELECT config FROM source_meta WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, sourceId]
        );
        let config = (cfg.rows && cfg.rows[0] && cfg.rows[0].config) || {};
        if (typeof config === 'string') {
          try {
            config = JSON.parse(config);
          } catch {
            config = {};
          }
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
        config.visibility = visibility;
        if (owner) config.owner_principal_id = owner;
        await c.query(
          `UPDATE source_meta SET config = $3::jsonb
            WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, sourceId, JSON.stringify(config)]
        );
        await audit(
          c,
          tenantId,
          actor,
          'source.acl.put',
          'control_source_acl',
          sourceId,
          visibility
        );
        const row = ins.rows[0];
        return {
          source_id: sourceId,
          kind: 'agent',
          acl_id: row.id,
          visibility: row.visibility,
          owner_principal: row.owner_principal,
          group_id: row.group_id,
        };
      }

      // mcp: replace grants
      const grants = body && Array.isArray(body.grants) ? body.grants : null;
      if (!grants) {
        const err = new Error('grants_required');
        err.code = 'GRANTS';
        throw err;
      }
      const normalized = [];
      for (const g of grants) {
        const principal_id =
          g && g.principal_id != null && String(g.principal_id).trim()
            ? String(g.principal_id).trim()
            : null;
        const group_id =
          g && g.group_id != null && String(g.group_id).trim()
            ? String(g.group_id).trim()
            : null;
        const scopeVis = normalizeVisibility(
          g && g.visibility != null ? String(g.visibility).trim() : ''
        );
        const isScope =
          (scopeVis === 'tenant' || scopeVis === 'global') &&
          !principal_id &&
          !group_id;
        if (isScope) {
          assertGlobalOnPlatform(tenantId, scopeVis);
          normalized.push({
            principal_id: null,
            group_id: null,
            visibility: scopeVis,
          });
          continue;
        }
        if (!principal_id && !group_id) {
          const err = new Error('grant_target_required');
          err.code = 'GRANT_TARGET';
          throw err;
        }
        if (principal_id && group_id) {
          const err = new Error('grant_one_target');
          err.code = 'GRANT_TARGET';
          throw err;
        }
        if (group_id && !UUID_RE.test(group_id)) {
          const err = new Error('group_id_invalid');
          err.code = 'GROUP_INVALID';
          throw err;
        }
        normalized.push({
          principal_id,
          group_id,
          visibility: group_id ? 'group' : 'private',
        });
      }
      await c.query(
        `DELETE FROM control_source_acl
          WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND resource_kind = 'mcp'`,
        [tenantId, sourceId]
      );
      const outGrants = [];
      for (const g of normalized) {
        const ins = await c.query(
          `INSERT INTO control_source_acl
             (tenant_id, source_meta_id, resource_kind, visibility, principal_id, group_id)
           VALUES ($1::uuid, $2::uuid, 'mcp', $3, $4, $5::uuid)
           RETURNING id::text AS id, principal_id, group_id::text AS group_id, visibility`,
          [tenantId, sourceId, g.visibility, g.principal_id, g.group_id]
        );
        outGrants.push(ins.rows[0]);
      }
      await audit(
        c,
        tenantId,
        actor,
        'source.acl.put',
        'control_source_acl',
        sourceId,
        `mcp:${outGrants.length}`
      );
      return { source_id: sourceId, kind: 'mcp', grants: outGrants };
    });
    return { status: 200, body: { acl: out } };
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      return { status: 404, body: { error: 'source_not_found' } };
    }
    if (err.code === 'VISIBILITY') {
      return { status: 400, body: { error: 'visibility_invalid' } };
    }
    if (err.code === 'GROUP_REQUIRED') {
      return { status: 400, body: { error: 'group_id_required' } };
    }
    if (err.code === 'GRANTS') {
      return { status: 400, body: { error: 'grants_required' } };
    }
    if (err.code === 'GRANT_TARGET') {
      return { status: 400, body: { error: err.message } };
    }
    if (err.code === 'GROUP_INVALID') {
      return { status: 400, body: { error: 'group_id_invalid' } };
    }
    if (err.code === 'GLOBAL_PLATFORM') {
      return { status: 400, body: { error: 'global_platform_only' } };
    }
    throw err;
  }
}

async function deleteSourceAclRow(client, tenantId, actor, sourceId, aclId) {
  if (!sourceId || !UUID_RE.test(sourceId) || !aclId || !UUID_RE.test(aclId)) {
    return { status: 400, body: { error: 'id_invalid' } };
  }
  const deleted = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `DELETE FROM control_source_acl
        WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid AND id = $3::uuid
          AND resource_kind = 'mcp'
      RETURNING id::text AS id`,
      [tenantId, sourceId, aclId]
    );
    if (!res.rows || !res.rows[0]) return null;
    await audit(
      c,
      tenantId,
      actor,
      'source.acl.delete',
      'control_source_acl',
      aclId,
      sourceId
    );
    return res.rows[0];
  });
  if (!deleted) return { status: 404, body: { error: 'acl_not_found' } };
  return { status: 200, body: { deleted: true, id: deleted.id } };
}

module.exports = {
  listPrincipals,
  upsertPrincipal,
  patchPrincipal,
  listGroups,
  createGroup,
  deleteGroup,
  listGroupMembers,
  putGroupMember,
  deleteGroupMember,
  getSourceAcl,
  putSourceAcl,
  deleteSourceAclRow,
};
