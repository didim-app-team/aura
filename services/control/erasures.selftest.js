'use strict';

const assert = require('assert');
const { createErasure, approveErasure, cancelErasure, getErasure } = require('./erasures');
const { personalSecretName } = require('./inputs-admin');
const { createAdminHandlers } = require('./admin-http');
const { isChatUserPath } = require('./principal-hmac');

const TENANT = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';

function fakePg(req, { exclusive = false, found = { memory_items: 3 } } = {}) {
  const calls = [];
  return {
    calls,
    has: (re) => calls.some(([t]) => re.test(t)),
    at: (re) => calls.findIndex(([t]) => re.test(t)),
    async query(text, params) {
      calls.push([text, params]);
      if (/compliance_erase_counts/.test(text)) return { rows: [{ n: { erase: found, retained: { account_records: 0 }, unverifiable: {} } }] };
      if (/INSERT INTO compliance_requests/.test(text)) return { rows: [{ request_id: params[0], status: 'planned' }] };
      if (/SELECT scope, principal_id, status/.test(text)) return { rows: req ? [req] : [] };
      if (/UPDATE compliance_requests/.test(text)) {
        if (exclusive) throw Object.assign(new Error('erasure_already_running'), { code: '23505' });
        return { rows: [{ request_id: ID, status: /'cancelled'/.test(text) ? 'cancelled' : 'approved' }] };
      }
      return { rows: [] };
    },
  };
}
const planned = { scope: 'user', principal_id: 'alice', status: 'planned', expired: false };
/** Personal data only the worker may delete, after the grace period. */
const ERASES = /DELETE FROM (?!compliance_requests)/;

async function main() {
  // Plan: validates, counts, deletes nothing.
  for (const [body, error] of [
    [{}, 'scope_invalid'],
    [{ scope: 'user' }, 'principal_id_required'],
    [{ scope: 'user', principal_id: '  ' }, 'principal_id_required'],
    [{ scope: 'tenant', principal_id: 'alice' }, 'principal_id_not_allowed'],
    [{ scope: 'user', principal_id: 'alice', origin: 'x' }, 'origin_invalid'],
  ]) {
    const pg = fakePg();
    assert.strictEqual((await createErasure(pg, TENANT, 'ops', body)).body.error, error);
    assert.strictEqual(pg.calls.length, 0);
  }
  let pg = fakePg();
  const plan = await createErasure(pg, TENANT, 'ops', { scope: 'user', principal_id: 'alice', origin: 'user_offboarding' });
  assert.strictEqual(plan.status, 201);
  assert.ok(!pg.has(ERASES) && !pg.has(/job_runs/));
  const auditRow = pg.calls.find(([t]) => /control_audit/.test(t));
  assert.ok(!JSON.stringify(auditRow[1]).includes('alice'), 'audit must not name the user');

  // An id that means nobody here is refused, not planned as "nothing to erase".
  pg = fakePg(null, { found: { memory_items: 0 } });
  assert.strictEqual((await createErasure(pg, TENANT, 'ops', { scope: 'user', principal_id: 'alcie' })).body.error, 'principal_not_found');
  assert.ok(!pg.has(/INSERT/));

  // Approve: every refusal leaves nothing behind.
  for (const [req, body, status, error] of [
    [null, { confirm: 'alice' }, 404, 'erasure_not_found'],
    [planned, {}, 400, 'confirm_mismatch'],
    [planned, { confirm: 'bob' }, 400, 'confirm_mismatch'],
    [{ ...planned, status: 'approved' }, { confirm: 'alice' }, 409, 'erasure_not_planned'],
    [{ ...planned, status: 'finished', principal_id: null }, { confirm: null }, 409, 'erasure_not_planned'],
    [{ ...planned, expired: true }, { confirm: 'alice' }, 409, 'plan_expired'],
    [{ ...planned, scope: 'tenant', principal_id: null }, { confirm: 'alice' }, 400, 'confirm_mismatch'],
  ]) {
    pg = fakePg(req);
    const r = await approveErasure(pg, TENANT, 'ops', ID, body);
    assert.deepStrictEqual([r.status, r.body.error], [status, error]);
    assert.ok(!pg.has(/DELETE|INSERT|^\s*UPDATE/));
  }

  // Approval only records and schedules; no personal data, secrets included, is touched.
  pg = fakePg(planned);
  assert.strictEqual((await approveErasure(pg, TENANT, 'ops', ID, { confirm: 'alice' })).status, 202);
  assert.ok(!pg.has(/DELETE|control_user_secrets|user_meta/));
  const sql = (re) => pg.calls[pg.at(re)][0];
  assert.match(sql(/UPDATE compliance_requests/), /approved_at = now\(\), execute_after = now\(\) \+ interval '24 hours'/);
  assert.match(sql(/INSERT INTO job_runs/), /now\(\) \+ interval '24 hours'/);
  // One transaction: approval, job and audit.
  const begins = pg.calls.filter(([t]) => /^\s*BEGIN/i.test(t)).length;
  assert.strictEqual(begins, 1);
  assert.ok(pg.at(/UPDATE compliance_requests/) < pg.at(/INSERT INTO job_runs/) && pg.at(/INSERT INTO job_runs/) < pg.at(/COMMIT/i));

  // Another request for the same user, or for the whole tenant, is active.
  pg = fakePg(planned, { exclusive: true });
  const clash = await approveErasure(pg, TENANT, 'ops', ID, { confirm: 'alice' });
  assert.deepStrictEqual([clash.status, clash.body.error], [409, 'erasure_already_running']);
  assert.ok(pg.has(/ROLLBACK/i) && !pg.has(/COMMIT|job_runs|DELETE/i));

  // Cancel: only while waiting.
  for (const status of ['planned', 'running', 'finished', 'failed', 'cancelled']) {
    pg = fakePg({ ...planned, status });
    const r = await cancelErasure(pg, TENANT, 'ops', ID);
    assert.deepStrictEqual([r.status, r.body.error, r.body.status], [409, 'erasure_not_cancellable', status]);
    assert.ok(!pg.has(/^\s*UPDATE/));
  }
  pg = fakePg({ ...planned, status: 'approved' });
  assert.strictEqual((await cancelErasure(pg, TENANT, 'ops', ID)).body.erasure.status, 'cancelled');
  assert.ok(pg.has(/UPDATE job_runs SET state = 'cancelled'/) && pg.has(/control_audit/));

  // The worker recomputes this name before deleting; same vector in services/compliance/src/secrets.rs.
  assert.strictEqual(personalSecretName(TENANT, 'alice', ID), 'aus-73751edf13893d1ff0f1cb3d');

  // Routes: ops only.
  assert.strictEqual((await getErasure(fakePg(), TENANT, 'x')).status, 400);
  const call = (role, method, path) =>
    createAdminHandlers({
      client: fakePg(planned),
      authenticate: () => ({ ok: true, actor: 'a', role, tenant_id: TENANT, principal_id: 'alice' }),
    }).dispatch({ method, path, headers: {}, body: { scope: 'user', principal_id: 'alice', confirm: 'alice' } });
  for (const [m, p] of [['GET', '/v1/erasures'], ['POST', '/v1/erasures'], ['GET', `/v1/erasures/${ID}`], ['POST', `/v1/erasures/${ID}/approve`], ['POST', `/v1/erasures/${ID}/cancel`]]) {
    assert.ok(!isChatUserPath(m, p));
    assert.strictEqual((await call('user', m, p)).status, 403);
  }
  assert.strictEqual((await call('ops', 'POST', '/v1/erasures')).status, 201);
  assert.strictEqual((await call('ops', 'GET', '/v1/erasures')).status, 200);
  assert.strictEqual((await call('ops', 'POST', `/v1/erasures/${ID}/approve`)).status, 202);
  // Routed to cancel (409: not approved yet), not to approve.
  assert.strictEqual((await call('ops', 'POST', `/v1/erasures/${ID}/cancel`)).body.error, 'erasure_not_cancellable');
  console.log('erasures.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
