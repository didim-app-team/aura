'use strict';

// Overlays keyed by (principal, target bundle version) · deploy/docs/overlay.md §2–§4.
// A principal acting through an agent is a delegated principal P(S, A); the relation lives in
// control_principal_delegations and is issued here only.

const { isDeepStrictEqual } = require('node:util');
const { withTenantTx } = require('./tenant-tx');
const { hasAdminValue, validateInputValue } = require('./inputs-schema');

const enabled = (tenant) =>
  !!tenant && (process.env.AURA_OVERLAY_TENANTS || '').split(',').some((id) => id.trim() === tenant);
const bad = (status, error) => ({ status, body: { error } });
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const RESERVED = ['owner_principal_id', 'visibility', 'runtime', '__proto__', 'constructor', 'prototype'];

/** Delegation row of a principal, or null when it is not delegated. Runs inside a tenant TX. */
async function findDelegation(c, principal) {
  const { rows } = await c.query(
    `SELECT principal_id, on_behalf_of, via_source_meta_id::text AS via_source_meta_id
       FROM control_principal_delegations WHERE principal_id = $1`,
    [principal],
  );
  return rows[0] || null;
}

/** True when `id` is a delegated principal. Ordinary principals must never take such an id. */
async function isDelegatedId(c, id) {
  const { rows } = await c.query(
    `SELECT to_regclass('control_principal_delegations') IS NOT NULL AS ok`,
  );
  if (!rows[0]?.ok) return false;
  return !!(await findDelegation(c, id));
}

/** P(subject, agent) if issued, without issuing it. */
/** An agent that declares `cfg.tools` may reach only those MCP versions (overlay.md §2.4). */
function declaresTool(agent, mcp) {
  const tools = agent?.config?.tools;
  if (!Array.isArray(tools)) return true;
  return tools.some((t) => t && t.server === mcp.name && String(t.version || '1') === mcp.version);
}

async function delegatedPrincipal(c, tenant, subject, agentId) {
  const { rows } = await c.query(
    `SELECT principal_id FROM control_principal_delegations
      WHERE tenant_id = $1 AND on_behalf_of = $2 AND via_source_meta_id = $3::uuid`,
    [tenant, subject, agentId],
  );
  return rows[0]?.principal_id || null;
}

/** Issue (idempotently) P(subject, agent). A delegated principal cannot delegate again. */
async function ensureDelegation(c, tenant, subject, agentId) {
  if (!subject?.trim() || !uuid.test(String(agentId || ''))) throw Error('invalid_principal');
  if (await findDelegation(c, subject)) throw Error('delegation_nested');
  const { rows } = await c.query(
    `INSERT INTO control_principal_delegations (principal_id, tenant_id, on_behalf_of, via_source_meta_id)
     VALUES (gen_random_uuid()::text, $1, $2, $3::uuid)
     ON CONFLICT (tenant_id, on_behalf_of, via_source_meta_id)
     DO UPDATE SET on_behalf_of = EXCLUDED.on_behalf_of
     RETURNING principal_id`,
    [tenant, subject, agentId],
  );
  return rows[0].principal_id;
}

/** Overlays of one target; each row carries its delegation (on_behalf_of · via) when delegated. */
async function list(c, tenant, source, principal = null) {
  const { rows } = await c.query(
    `SELECT o.id,o.principal_id,o.updated_at,o.revision::text,
            d.on_behalf_of, d.via_source_meta_id::text AS via_source_meta_id,
            coalesce(jsonb_object_agg(b.input_name,
              CASE WHEN b.user_secret_id IS NULL THEN jsonb_build_object('value',b.value)
                   ELSE jsonb_build_object('user_secret_id',b.user_secret_id) END)
              FILTER (WHERE b.input_name IS NOT NULL),'{}') bindings,
            array_agg(b.input_name) FILTER (WHERE b.assigned_by_admin) locked
       FROM control_overlays o
       LEFT JOIN control_overlay_bindings b ON o.id=b.overlay_id
       LEFT JOIN control_principal_delegations d ON d.principal_id=o.principal_id
      WHERE o.tenant_id=$1 AND o.source_meta_id=$2
        AND ($3::text IS NULL OR o.principal_id=$3)
      GROUP BY o.id, d.principal_id ORDER BY o.updated_at DESC`,
    [tenant, source, principal],
  );
  return rows;
}

/**
 * Create, change or remove the overlay of `principal` on `src`.
 * `agent` is the via agent version when `principal` is delegated (null otherwise).
 * Without `adminActor` this is the user's first registration (or own draft) path.
 */
async function save(client, tenant, principal, src, body, adminActor, opts = {}) {
  const { remove = false, dryRun = false, agent = null } = opts;
  const admin = !!adminActor;
  if (!principal?.trim()) return bad(400, 'principal_required');
  if (remove && (!admin || !body.reason?.trim())) return bad(400, 'reason_required');
  const changes = body.bindings;
  if (!remove && (!changes || typeof changes !== 'object' || Array.isArray(changes)))
    return bad(400, 'bindings_required');
  return withTenantTx(client, tenant, async (c) => {
    // Serialize first insert too. Publication takes a conflicting lock on the draft.
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      JSON.stringify([tenant, principal, src.id]),
    ]);
    const delegation = await findDelegation(c, principal);
    if ((delegation?.via_source_meta_id ?? null) !== (agent?.id ?? null)) return bad(400, 'invalid_principal');
    // Agent settings belong to whoever runs the agent; a delegated principal never runs one.
    if (delegation && src.kind !== 'mcp') return bad(400, 'invalid_principal');
    const owner = delegation ? delegation.on_behalf_of : principal;
    if (!remove && (src.status === 'retired' || agent?.status === 'retired'))
      return bad(409, 'source_retired');
    let draft = false;
    if (!admin && agent) {
      const { rows } = await c.query(
        `SELECT ephemeral,config->>'owner_principal_id' AS owner FROM source_meta
          WHERE id=$1 AND kind='agent' AND status='active' FOR SHARE`,
        [agent.id],
      );
      if (!rows.length && agent.tenant_id === tenant) return bad(403, 'agent_unavailable');
      draft = rows[0]?.ephemeral && rows[0].owner === owner;
      if (agent.ephemeral && !draft) return bad(403, 'draft_owner_required');
    }
    const [old] = await list(c, tenant, src.id, principal);
    if (remove && !old) return bad(404, 'overlay_not_found');
    if ((admin || body.revision != null) && String(body.revision ?? 0) !== (old?.revision ?? '0'))
      return bad(409, 'revision_conflict');
    if (admin && !old && !remove && !Object.values(changes).some(Boolean))
      return bad(400, 'bindings_required');
    const next = new Map(Object.entries(old?.bindings || {}));
    const locked = new Set(old?.locked || []);
    const fields = new Map((src.inputs || []).map((i) => [i.name, i]));
    if (remove) next.clear();
    for (const [name, b] of Object.entries(remove ? {} : changes)) {
      if (RESERVED.includes(name) || (name === 'tools' && src.entrypoint === 'aura:createAgent'))
        return bad(400, 'reserved_field');
      const item = fields.get(name);
      const freeConfig = admin && name !== 'tools' && !item && Object.hasOwn(src.config || {}, name);
      if (!item && !freeConfig) return bad(400, 'input_unknown');
      // Users register only for the agent they act through.
      if (!admin && (!agent || !item.user_editable)) return bad(403, 'input_not_editable');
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
          [tenant, owner, b.user_secret_id],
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
              'INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,kind) VALUES($1,$2,$3,$4) RETURNING id,revision',
              [tenant, principal, src.id, src.kind],
            )
      ).rows;
      if (old) await c.query('DELETE FROM control_overlay_bindings WHERE overlay_id=$1', [old.id]);
      for (const [name, b] of next)
        await c.query(
          `INSERT INTO control_overlay_bindings
             (tenant_id,principal_id,overlay_id,input_name,user_secret_id,secret_owner_id,value,assigned_by_admin)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            tenant,
            principal,
            row.id,
            name,
            b.user_secret_id || null,
            b.user_secret_id ? owner : null,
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
        adminActor || owner,
        row ? 'overlay.save' : 'overlay.delete',
        row?.id || old?.id,
        body.reason || null,
      ],
    );
    return { status: 200, body: { revision: row?.revision ?? '0' } };
  });
}

module.exports = {
  enabled,
  declaresTool,
  findDelegation,
  isDelegatedId,
  delegatedPrincipal,
  ensureDelegation,
  list,
  save,
};
