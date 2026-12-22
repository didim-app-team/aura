'use strict';

const assert = require('assert');
const { createErasure, approveErasure, getErasure } = require('./erasures');
const { createAdminHandlers } = require('./admin-http');
const { isChatUserPath } = require('./principal-hmac');

const TENANT = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';

function fakePg(req, { secrets = [], unique = false } = {}) {
  const calls = [];
  return {
    calls,
    has: (re) => calls.some(([t]) => re.test(t)),
    async query(text, params) {
      calls.push([text, params]);
      if (/compliance_erase_counts/.test(text)) return { rows: [{ n: { erase: { memory_items: 3 }, remain: {} } }] };
      if (/INSERT INTO compliance_requests/.test(text)) return { rows: [{ request_id: params[0], status: 'planned' }] };
      if (/SELECT scope, principal_id, status/.test(text)) return { rows: req ? [req] : [] };
      if (/SELECT id::text AS id, k8s_name/.test(text)) return { rows: secrets };
      if (/UPDATE compliance_requests/.test(text)) {
        if (unique) throw Object.assign(new Error('dup'), { code: '23505' });
        return { rows: [{ request_id: ID, status: 'approved' }] };
      }
      return { rows: [] };
    },
  };
}
const planned = { scope: 'user', principal_id: 'alice', status: 'planned', expired: false };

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
  assert.ok(!pg.has(/DELETE FROM (?!compliance_requests)|job_runs/));
  const auditRow = pg.calls.find(([t]) => /control_audit/.test(t));
  assert.ok(!JSON.stringify(auditRow[1]).includes('alice'), 'audit must not name the user');

  // Approve: every refusal happens before anything is deleted.
  for (const [req, body, status, error] of [
    [null, { confirm: 'alice' }, 404, 'erasure_not_found'],
    [planned, {}, 400, 'confirm_mismatch'],
    [planned, { confirm: 'bob' }, 400, 'confirm_mismatch'],
    [{ ...planned, status: 'completed', principal_id: null }, { confirm: null }, 409, 'erasure_not_planned'],
    [{ ...planned, expired: true }, { confirm: 'alice' }, 409, 'plan_expired'],
    [{ ...planned, scope: 'tenant', principal_id: null }, { confirm: 'alice' }, 400, 'confirm_mismatch'],
  ]) {
    pg = fakePg(req, { secrets: [{ id: ID, k8s_name: 's' }] });
    const store = { remove: async () => assert.fail('must not delete') };
    const r = await approveErasure(pg, store, TENANT, 'ops', ID, body);
    assert.deepStrictEqual([r.status, r.body.error], [status, error]);
    assert.ok(!pg.has(/DELETE|INSERT INTO job_runs/));
  }

  pg = fakePg(planned, { secrets: [{ id: ID, k8s_name: 'u-1' }] });
  const removed = [];
  const store = { remove: async (n) => removed.push(n) };
  const ok = await approveErasure(pg, store, TENANT, 'ops', ID, { confirm: 'alice' });
  assert.strictEqual(ok.status, 202);
  assert.deepStrictEqual(removed, ['u-1']);
  assert.ok(pg.has(/DELETE FROM control_user_secrets/) && pg.has(/INSERT INTO job_runs/));
  // Accounts and assets are offboarding's business.
  assert.ok(!pg.has(/DELETE FROM (control_principals|local_auth_credentials|source_meta|control_source_acl|user_meta) /));

  // A secret value that cannot be removed stops the approval and keeps its row.
  pg = fakePg(planned, { secrets: [{ id: ID, k8s_name: 'u-1' }] });
  await assert.rejects(
    approveErasure(pg, { remove: async () => { throw new Error('k8s_down'); } }, TENANT, 'ops', ID, { confirm: 'alice' }),
    /k8s_down/
  );
  assert.ok(!pg.has(/DELETE|INSERT INTO job_runs/));
  assert.strictEqual((await approveErasure(pg, null, TENANT, 'ops', ID, { confirm: 'alice' })).status, 501);

  pg = fakePg(planned, { unique: true });
  assert.strictEqual((await approveErasure(pg, store, TENANT, 'ops', ID, { confirm: 'alice' })).body.error, 'erasure_already_running');

  // Routes: ops only.
  assert.strictEqual((await getErasure(fakePg(), TENANT, 'x')).status, 400);
  const call = (role, method, path) =>
    createAdminHandlers({
      client: fakePg(planned),
      authenticate: () => ({ ok: true, actor: 'a', role, tenant_id: TENANT, principal_id: 'alice' }),
    }).dispatch({ method, path, headers: {}, body: { scope: 'user', principal_id: 'alice', confirm: 'alice' } });
  for (const [m, p] of [['GET', '/v1/erasures'], ['POST', '/v1/erasures'], ['GET', `/v1/erasures/${ID}`], ['POST', `/v1/erasures/${ID}/approve`]]) {
    assert.ok(!isChatUserPath(m, p));
    assert.strictEqual((await call('user', m, p)).status, 403);
  }
  assert.strictEqual((await call('ops', 'POST', '/v1/erasures')).status, 201);
  assert.strictEqual((await call('ops', 'GET', '/v1/erasures')).status, 200);
  assert.strictEqual((await call('ops', 'POST', `/v1/erasures/${ID}/approve`)).status, 202);
  console.log('erasures.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
