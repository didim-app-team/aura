'use strict';

/**
 * Personal-data erase requests (deploy/docs/compliance-erase.md): plan → approve → worker.
 * Ops only. Also the entry point for user/tenant offboarding (`createErasure` + `approveErasure`):
 * this module never deletes accounts, agents or MCP assets.
 */

const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGINS = new Set(['manual', 'user_offboarding', 'tenant_offboarding']);
/** An old plan no longer shows what would be deleted. */
const PLAN_MAX_AGE = '24 hours';

const COLS = `request_id::text AS request_id, scope, principal_id, origin, origin_ref, status, pass, plan, report,
              requested_by, approved_by, created_at, approved_at, finished_at`;

const bad = (status, error, extra = {}) => ({ status, body: { error, ...extra } });

async function counts(c, principalId) {
  const r = await c.query('SELECT compliance_erase_counts($1, now()) AS n', [principalId]);
  return r.rows[0].n;
}

async function audit(c, tenantId, actor, action, requestId) {
  // The request id only: the audit log must not become another place that names the erased user.
  await c.query(
    `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason)
     VALUES ($1::uuid, $2, $3, 'compliance_requests', $4, NULL)`,
    [tenantId, actor, action, requestId]
  );
}

/** Count what would be deleted and what would be left. Deletes nothing. */
async function createErasure(client, tenantId, actor, body) {
  const scope = body.scope;
  if (scope !== 'user' && scope !== 'tenant') return bad(400, 'scope_invalid');
  const principalId = body.principal_id != null ? String(body.principal_id).trim() : '';
  if (scope === 'user' && !principalId) return bad(400, 'principal_id_required');
  if (scope === 'tenant' && principalId) return bad(400, 'principal_id_not_allowed');
  const origin = body.origin || 'manual';
  if (!ORIGINS.has(origin)) return bad(400, 'origin_invalid');
  const requestId = crypto.randomUUID();
  const subjectHash = crypto
    .createHash('sha256')
    .update(`${requestId}:${principalId || tenantId}`)
    .digest('hex');
  const row = await withTenantTx(client, tenantId, async (c) => {
    // Expired plans can no longer be approved; they would only keep naming a user.
    await c.query(
      `DELETE FROM compliance_requests WHERE status = 'planned' AND created_at < now() - interval '${PLAN_MAX_AGE}'`
    );
    const plan = await counts(c, principalId || null);
    const ins = await c.query(
      `INSERT INTO compliance_requests
         (request_id, tenant_id, scope, principal_id, subject_hash, origin, origin_ref, plan, requested_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb, $9)
       RETURNING ${COLS}`,
      [
        requestId,
        tenantId,
        scope,
        principalId || null,
        subjectHash,
        origin,
        body.origin_ref != null ? String(body.origin_ref) : null,
        JSON.stringify(plan),
        actor,
      ]
    );
    await audit(c, tenantId, actor, 'erasure.plan', requestId);
    return ins.rows[0];
  });
  return { status: 201, body: { erasure: row } };
}

async function getErasure(client, tenantId, id) {
  if (!UUID_RE.test(id)) return bad(400, 'request_id_invalid');
  const r = await withTenantTx(client, tenantId, (c) =>
    c.query(`SELECT ${COLS} FROM compliance_requests WHERE request_id = $1::uuid`, [id])
  );
  return r.rows[0] ? { status: 200, body: { erasure: r.rows[0] } } : bad(404, 'erasure_not_found');
}

async function listErasures(client, tenantId) {
  const r = await withTenantTx(client, tenantId, (c) =>
    c.query(`SELECT ${COLS} FROM compliance_requests ORDER BY created_at DESC LIMIT 100`)
  );
  return { status: 200, body: { erasures: r.rows } };
}

/** Values live in K8s, which only control-admin can reach. K8s first: a row left behind is retried. */
async function eraseSecrets(client, store, tenantId, principalId) {
  const mine = '($1::text IS NULL OR principal_id = $1)';
  const found = await withTenantTx(client, tenantId, (c) =>
    c.query(`SELECT id::text AS id, k8s_name FROM control_user_secrets WHERE ${mine}`, [principalId])
  );
  if (!found.rows.length) return 0;
  if (!store) return null;
  for (const s of found.rows) await store.remove(s.k8s_name);
  const ids = found.rows.map((s) => s.id);
  await withTenantTx(client, tenantId, async (c) => {
    await c.query('DELETE FROM user_meta_items WHERE user_secret_id::text = ANY($1::text[])', [ids]);
    await c.query('DELETE FROM control_user_secrets WHERE id::text = ANY($1::text[])', [ids]);
  });
  return ids.length;
}

/**
 * Irreversible. `confirm` must repeat the user id (or tenant id), so a wrong request id is not enough.
 * @param {{ remove: Function }|null} secretsStore personal secret values (ns aura-mcp-secrets)
 */
async function approveErasure(client, secretsStore, tenantId, actor, id, body) {
  if (!UUID_RE.test(id)) return bad(400, 'request_id_invalid');
  const load = (c, lock) =>
    c.query(
      `SELECT scope, principal_id, status, created_at < now() - interval '${PLAN_MAX_AGE}' AS expired
         FROM compliance_requests WHERE request_id = $1::uuid ${lock}`,
      [id]
    );
  const refuse = (req) => {
    if (!req) return bad(404, 'erasure_not_found');
    if (req.status !== 'planned') return bad(409, 'erasure_not_planned', { status: req.status });
    if (req.expired) return bad(409, 'plan_expired');
    const expected = req.scope === 'user' ? req.principal_id : tenantId;
    return body.confirm === expected ? null : bad(400, 'confirm_mismatch');
  };
  const req = (await withTenantTx(client, tenantId, (c) => load(c, ''))).rows[0];
  const refused = refuse(req);
  if (refused) return refused;

  const secrets = await eraseSecrets(client, secretsStore, tenantId, req.principal_id);
  if (secrets === null) return bad(501, 'secrets_store_unavailable');
  try {
    return await withTenantTx(client, tenantId, async (c) => {
      const again = refuse((await load(c, 'FOR UPDATE')).rows[0]);
      if (again) return again;
      const upd = await c.query(
        `UPDATE compliance_requests
            SET status = 'approved', approved_by = $2, approved_at = now(),
                report = jsonb_build_object('approval', jsonb_build_object('personal_secrets', $3::int))
          WHERE request_id = $1::uuid RETURNING ${COLS}`,
        [id, actor, secrets]
      );
      // Same transaction: approved without a job, or a job without approval, cannot exist.
      await c.query(
        `INSERT INTO job_runs (job, state, ref)
         VALUES ('compliance.erase', 'queued', jsonb_build_object('tenant_id', $1::text, 'request_id', $2::text))`,
        [tenantId, id]
      );
      await audit(c, tenantId, actor, 'erasure.approve', id);
      return { status: 202, body: { erasure: upd.rows[0] } };
    });
  } catch (err) {
    if (err && err.code === '23505') return bad(409, 'erasure_already_running');
    throw err;
  }
}

module.exports = { createErasure, getErasure, listErasures, approveErasure };
