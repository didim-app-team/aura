'use strict';

const { isDeepStrictEqual } = require('node:util');
const { withTenantTx } = require('./tenant-tx');
const { hasAdminValue, validateInputValue } = require('./inputs-schema');

const enabled = (tenant) =>
  !!tenant && (process.env.AURA_CONTEXT_OVERLAY_TENANTS || '').split(',').some((id) => id.trim() === tenant);
const bad = (status, error) => ({ status, body: { error } });
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

async function list(c, tenant, source, principal = null, context = null) {
  const { rows } = await c.query(
    `SELECT o.id,o.principal_id,o.context_agent_id,o.updated_at,o.revision::text,
            coalesce(jsonb_object_agg(b.input_name,
              CASE WHEN b.user_secret_id IS NULL THEN jsonb_build_object('value',b.value)
                   ELSE jsonb_build_object('user_secret_id',b.user_secret_id) END)
              FILTER (WHERE b.input_name IS NOT NULL),'{}') bindings,
            array_agg(b.input_name) FILTER (WHERE b.assigned_by_admin) locked
       FROM control_overlays o LEFT JOIN control_overlay_bindings b ON o.id=b.overlay_id
      WHERE o.tenant_id=$1 AND o.source_meta_id=$2
        AND ($3::text IS NULL OR (o.principal_id=$3 AND o.context_agent_id IS NOT DISTINCT FROM $4::uuid))
      GROUP BY o.id ORDER BY o.updated_at DESC`,
    [tenant, source, principal, context],
  );
  return rows;
}

async function save(
  client,
  tenant,
  principal,
  src,
  context,
  body,
  adminActor,
  remove = false,
  dryRun = false,
) {
  const admin = !!adminActor;
  const ctx = context?.id || null;
  if (!principal?.trim() || (src.kind === 'mcp' ? context?.kind !== 'agent' : ctx !== null))
    return bad(400, 'invalid_context');
  if (remove && (!admin || !body.reason?.trim())) return bad(400, 'reason_required');
  const changes = body.bindings;
  if (!remove && (!changes || typeof changes !== 'object' || Array.isArray(changes)))
    return bad(400, 'bindings_required');
  return withTenantTx(client, tenant, async (c) => {
    // Serialize first insert too. Publication takes a conflicting lock on the draft.
    const key = [tenant, principal, src.id, ctx];
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(key)]);
    let draft = false;
    if (!remove && (src.status === 'retired' || context?.status === 'retired'))
      return bad(409, 'source_retired');
    if (!admin && ctx) {
      const { rows } = await c.query(
        `SELECT ephemeral,config->>'owner_principal_id' AS owner FROM source_meta
          WHERE id=$1 AND kind='agent' AND status='active' FOR SHARE`,
        [ctx],
      );
      if (!rows.length && context.tenant_id === tenant) return bad(403, 'context_unavailable');
      draft = rows[0]?.ephemeral && rows[0].owner === principal;
      if (context.ephemeral && !draft) return bad(403, 'draft_owner_required');
    }
    const [old] = await list(c, tenant, src.id, principal, ctx);
    if ((admin || body.revision != null) && String(body.revision ?? 0) !== (old?.revision ?? '0'))
      return bad(409, 'revision_conflict');
    if (admin && !old && !remove && !Object.values(changes).some(Boolean))
      return bad(400, 'bindings_required');
    const next = new Map(Object.entries(old?.bindings || {}));
    const locked = new Set(old?.locked || []);
    const fields = new Map((src.inputs || []).map((i) => [i.name, i]));
    if (remove) next.clear();
    for (const [name, b] of Object.entries(remove ? {} : changes)) {
      if (
        ['owner_principal_id', 'visibility', 'runtime', '__proto__', 'constructor', 'prototype'].includes(
          name,
        ) ||
        (name === 'tools' && src.entrypoint === 'aura:createAgent')
      )
        return bad(400, 'reserved_field');
      const item = fields.get(name);
      const freeConfig =
        admin &&
        !['owner_principal_id', 'visibility', 'runtime', 'tools', '__proto__'].includes(name) &&
        !item &&
        Object.hasOwn(src.config || {}, name);
      if (!item && !freeConfig) return bad(400, 'input_unknown');
      if (!admin && (!ctx || !item.user_editable)) return bad(403, 'input_not_editable');
      if (!admin && isDeepStrictEqual(next.get(name) ?? null, b)) continue;
      if (
        !admin &&
        (locked.has(name) ||
          (!draft &&
            (next.has(name) ||
              !item.required ||
              hasAdminValue(item, src.config, src.secret_refs) ||
              b === null)))
      )
        return bad(403, 'binding_locked');
      if (b === null) {
        next.delete(name);
        locked.delete(name);
        continue;
      }
      if (!b || typeof b !== 'object' || Object.keys(b).length !== 1) return bad(400, 'input_value_invalid');
      if (item?.secret) {
        if (!uuid.test(b.user_secret_id)) return bad(400, 'secret_id_required');
        const own = await c.query(
          'SELECT id FROM control_user_secrets WHERE tenant_id=$1 AND principal_id=$2 AND id=$3 FOR KEY SHARE',
          [tenant, principal, b.user_secret_id],
        );
        if (!own.rows.length) return bad(403, 'secret_forbidden');
      } else {
        if (b.value == null) return bad(400, 'value_required');
        try {
          if (item) validateInputValue(item, b.value);
        } catch {
          return bad(400, 'input_value_invalid');
        }
      }
      if (admin) locked.add(name);
      next.set(name, b);
    }
    if (
      !remove &&
      isDeepStrictEqual(Object.fromEntries(next), old?.bindings || {}) &&
      (!admin || !Object.keys(changes).length)
    )
      return { status: 200, body: { revision: old?.revision ?? '0' } };
    if (dryRun) return { status: 200, body: { validated: true } };
    let row;
    if (!next.size) {
      if (old) await c.query('DELETE FROM control_overlays WHERE id=$1', [old.id]);
    } else {
      [row] = (
        old
          ? await c.query(
              'UPDATE control_overlays SET revision=revision+1,updated_at=now() WHERE id=$1 RETURNING id,revision',
              [old.id],
            )
          : await c.query(
              'INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,context_agent_id,kind) VALUES($1,$2,$3,$4,$5) RETURNING id,revision',
              [...key, src.kind],
            )
      ).rows;
      if (old) await c.query('DELETE FROM control_overlay_bindings WHERE overlay_id=$1', [old.id]);
      for (const [name, b] of next)
        await c.query(
          `INSERT INTO control_overlay_bindings(tenant_id,principal_id,overlay_id,input_name,user_secret_id,value,assigned_by_admin)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            tenant,
            principal,
            row.id,
            name,
            b.user_secret_id || null,
            b.user_secret_id ? null : JSON.stringify(b.value),
            locked.has(name),
          ],
        );
    }
    await c.query(
      `INSERT INTO control_audit(tenant_id,actor,action,resource_type,resource_id,reason)
      VALUES($1,$2,$3,'control_overlays',$4,$5)`,
      [
        tenant,
        adminActor || principal,
        row ? 'overlay.save' : 'overlay.delete',
        row?.id || old?.id,
        body.reason || null,
      ],
    );
    return { status: 200, body: { revision: row?.revision ?? '0' } };
  });
}

module.exports = { enabled, list, save };
