'use strict';

/**
 * Personal-data erase requests (deploy/docs/compliance-erase.md): plan → approve → 24 h grace → worker.
 * Nothing is deleted here, personal secrets included: until the worker starts, `cancelErasure` undoes it all.
 * Ops only. Also the entry point for user/tenant offboarding (`createErasure` + `approveErasure`):
 * this module never deletes accounts, agents or MCP assets.
 */

const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORIGINS = new Set(['manual', 'user_offboarding', 'tenant_offboarding']);
/** An old plan no longer shows what would be deleted. */
const PLAN_MAX_AGE = '24 hours';
/** Between approval and the first deletion. Not related to PLAN_MAX_AGE; the DDL refuses less. */
const ERASE_GRACE = '24 hours';

const COLS = `request_id::text AS request_id, scope, principal_id, origin, origin_ref, status, verification, pass, plan, report,
              requested_by, approved_by, cancelled_by, created_at, approved_at, execute_after, finished_at`;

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
    // The id must mean someone in this tenant; a typo would otherwise be approved as "nothing to erase".
    const found = [...Object.values(plan.erase), ...Object.values(plan.retained)].some((n) => n > 0);
    if (scope === 'user' && !found) return null;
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
  return row ? { status: 201, body: { erasure: row } } : bad(404, 'principal_not_found');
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

/** Lock the request and hand it to `change`; both happen in one transaction. */
function withRequest(client, tenantId, id, change) {
  return withTenantTx(client, tenantId, async (c) => {
    const r = await c.query(
      `SELECT scope, principal_id, status, created_at < now() - interval '${PLAN_MAX_AGE}' AS expired
         FROM compliance_requests WHERE request_id = $1::uuid FOR UPDATE`,
      [id]
    );
    return r.rows[0] ? change(c, r.rows[0]) : bad(404, 'erasure_not_found');
  });
}

/**
 * Start the grace period. `confirm` must repeat the user id (or tenant id), so a wrong request id is not enough.
 * The approval moment is the cutoff: what the user creates from now on is kept.
 */
async function approveErasure(client, tenantId, actor, id, body) {
  if (!UUID_RE.test(id)) return bad(400, 'request_id_invalid');
  try {
    return await withRequest(client, tenantId, id, async (c, req) => {
      if (req.status !== 'planned') return bad(409, 'erasure_not_planned', { status: req.status });
      if (req.expired) return bad(409, 'plan_expired');
      if (body.confirm !== (req.scope === 'user' ? req.principal_id : tenantId)) return bad(400, 'confirm_mismatch');
      const upd = await c.query(
        `UPDATE compliance_requests
            SET status = 'approved', approved_by = $2, approved_at = now(), execute_after = now() + interval '${ERASE_GRACE}'
          WHERE request_id = $1::uuid RETURNING ${COLS}`,
        [id, actor]
      );
      // Same transaction: approved without a job, or a job without approval, cannot exist.
      await c.query(
        `INSERT INTO job_runs (job, state, ref, not_before)
         VALUES ('compliance.erase', 'queued', jsonb_build_object('tenant_id', $1::text, 'request_id', $2::text),
                 now() + interval '${ERASE_GRACE}')`,
        [tenantId, id]
      );
      await audit(c, tenantId, actor, 'erasure.approve', id);
      return { status: 202, body: { erasure: upd.rows[0] } };
    });
  } catch (err) {
    // compliance_requests_exclusive: same subject, or a tenant-wide request next to a user's.
    if (err && err.code === '23505') return bad(409, 'erasure_already_running');
    throw err;
  }
}

/** Possible until the worker has started; then it is too late. */
async function cancelErasure(client, tenantId, actor, id) {
  if (!UUID_RE.test(id)) return bad(400, 'request_id_invalid');
  return withRequest(client, tenantId, id, async (c, req) => {
    if (req.status !== 'approved') return bad(409, 'erasure_not_cancellable', { status: req.status });
    const upd = await c.query(
      `UPDATE compliance_requests
          SET status = 'cancelled', cancelled_by = $2, finished_at = now(), principal_id = NULL
        WHERE request_id = $1::uuid RETURNING ${COLS}`,
      [id, actor]
    );
    await c.query(
      `UPDATE job_runs SET state = 'cancelled', finished_at = now()
        WHERE job = 'compliance.erase' AND state = 'queued' AND ref ->> 'request_id' = $1`,
      [id]
    );
    await audit(c, tenantId, actor, 'erasure.cancel', id);
    return { status: 200, body: { erasure: upd.rows[0] } };
  });
}

module.exports = { createErasure, getErasure, listErasures, approveErasure, cancelErasure };
