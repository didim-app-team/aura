'use strict';

const assert = require('assert');
const fixture = require('./testdata/tool-policies.cases.json');
const { composeToolPolicies } = require('./tool-policies');
const { createAdminHandlers } = require('./admin-http');
const { DEFAULT_PLATFORM_TENANT_ID: PLATFORM } = require('./acl-enforce');

const TENANT = '11111111-1111-4111-8111-111111111111';
const ID = '22222222-2222-4222-8222-222222222222';
const PLATFORM_ID = '33333333-3333-4333-8333-333333333333';

for (const c of fixture.cases) {
  assert.deepStrictEqual(
    composeToolPolicies(c.tenant, c.platform),
    { status: 'ok', default: { mode: 'auto' }, tools: c.expect },
    c.name
  );
}

function row(over) {
  return { server: 'gmail', version: null, tool: 'send_email', mode: 'required', risk: 'high', timeout_s: 60, approver: 'self', ...over };
}

/** Tenant-scoped like RLS: a query only sees rows of the tenant in the GUC. */
function fakePg(rows, source = null) {
  const calls = [];
  let guc = null;
  return {
    calls,
    async query(text, params = []) {
      calls.push([text, params]);
      if (/set_config/.test(text)) guc = params[0];
      const mine = rows.filter((r) => r.tenant_id === guc);
      if (/INSERT INTO control_tool_policies/.test(text)) {
        const [tenant_id, server, version, tool, mode, risk, timeout_s, reason, updated_by] = params;
        return { rows: [{ id: ID, tenant_id, server, version, tool, mode, risk, timeout_s, reason, updated_by }] };
      }
      if (/DELETE FROM control_tool_policies/.test(text)) return { rows: mine.filter((r) => r.id === params[1]) };
      if (/FROM control_tool_policies/.test(text)) return { rows: mine };
      if (/FROM source_meta/.test(text)) return { rows: source && guc === TENANT ? [source] : [] };
      return { rows: [] };
    },
  };
}

(async () => {
  const rows = [
    { id: ID, tenant_id: TENANT, ...row({ mode: 'auto', risk: 'low' }) },
    { id: PLATFORM_ID, tenant_id: PLATFORM, ...row({}) },
    { id: PLATFORM_ID, tenant_id: PLATFORM, ...row({ version: '9', tool: 'other', mode: 'deny' }) },
  ];
  const call = (pg, method, path, extra = {}, opts = {}) =>
    createAdminHandlers({
      client: pg,
      authenticate: () => ({ ok: true, actor: 'ops', role: 'ops' }),
      ...opts,
    }).dispatch({
      method,
      path,
      authorization: 'x',
      headers: { 'x-aura-tenant-id': TENANT },
      query: Object.fromEntries(new URL(path, 'http://x').searchParams),
      ...extra,
    });

  // List: the platform's rows are visible but not editable; the preview is the strictest of both.
  let pg = fakePg(rows);
  let r = await call(pg, 'GET', '/v1/tool-policies?server=gmail&version=3');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.items.map((i) => [i.scope, i.editable]), [['tenant', true], ['platform', false], ['platform', false]]);
  assert.strictEqual(r.body.effective.tools.send_email.mode, 'required');
  assert.ok(!r.body.effective.tools.other, 'a row for another version must not show in this preview');

  // Put: validated before any query, audited with who/what in the same transaction.
  for (const [body, error] of [
    [{ tool: 't', mode: 'auto' }, 'server_required'],
    [{ server: 's', mode: 'auto' }, 'tool_required'],
    [{ server: 's', tool: 't', mode: 'ask' }, 'mode_invalid'],
    [{ server: 's', tool: 't', mode: 'auto', risk: 'x' }, 'risk_invalid'],
    [{ server: 's', tool: 't', mode: 'auto', timeout_s: 5 }, 'timeout_invalid'],
    [{ server: 's', tool: 't', mode: 'auto', approver: 'group:x' }, 'approver_invalid'],
  ]) {
    pg = fakePg([]);
    r = await call(pg, 'PUT', '/v1/tool-policies', { body });
    assert.deepStrictEqual([r.status, r.body.error, pg.calls.length], [400, error, 0]);
  }
  pg = fakePg([]);
  r = await call(pg, 'PUT', '/v1/tool-policies', { body: row({ version: ' ', reason: 'mail' }) });
  assert.strictEqual(r.body.policy.version, null, 'blank version means every version');
  const audit = pg.calls.find(([t]) => /INSERT INTO control_audit/.test(t));
  assert.strictEqual(audit[1][2], 'tool_policy.put');
  assert.strictEqual(JSON.parse(audit[1][5]).mode, 'required');
  assert.ok(pg.calls.indexOf(audit) < pg.calls.findIndex(([t]) => t === 'COMMIT'));

  // Delete: needs a reason; a platform row is out of a tenant's reach.
  assert.strictEqual((await call(fakePg(rows), 'DELETE', `/v1/tool-policies/${ID}`)).body.error, 'reason_required');
  assert.strictEqual((await call(fakePg(rows), 'DELETE', `/v1/tool-policies/${ID}`, { body: { reason: 'x' } })).status, 200);
  pg = fakePg(rows);
  r = await call(pg, 'DELETE', `/v1/tool-policies/${PLATFORM_ID}`, { body: { reason: 'x' } });
  assert.strictEqual(r.status, 404);
  assert.ok(!pg.calls.some(([t]) => /control_audit/.test(t)));

  // Chat users: effective modes and tool names only.
  const user = { authenticate: () => ({ ok: true, actor: 'alice', role: 'user', tenant_id: TENANT, principal_id: 'alice' }) };
  assert.strictEqual((await call(fakePg(rows), 'GET', '/v1/tool-policies?server=gmail', {}, user)).status, 403);
  assert.strictEqual((await call(fakePg(rows), 'PUT', '/v1/tool-policies', { body: row({}) }, user)).status, 403);
  r = await call(fakePg(rows), 'GET', '/v1/tool-policies/effective?server=gmail&version=3', {}, user);
  assert.strictEqual(r.body.effective.tools.send_email.mode, 'required');
  assert.ok(!r.body.items);

  // tools/list runs as the caller and routes by the source's runtime.
  let sent;
  const rpc = { mcpToolRpc: async (p) => ((sent = p), { ok: true, tools: [{ name: 'a', annotations: { readOnlyHint: true }, inputSchema: {} }] }) };
  r = await call(fakePg([], { runtime: 'python' }), 'GET', '/v1/mcp-tools?server=gmail&version=3', {}, { ...user, ...rpc });
  assert.deepStrictEqual(r.body.tools, [{ name: 'a', description: null, annotations: { readOnlyHint: true } }]);
  assert.strictEqual(sent.runtime, 'python');
  assert.deepStrictEqual(sent.principal, { id: 'alice', tenant_id: TENANT });
  r = await call(fakePg([], {}), 'GET', '/v1/mcp-tools?server=gmail&version=3', {}, { mcpToolRpc: async () => ({ ok: false, error: 'acl_denied' }) });
  assert.deepStrictEqual([r.status, r.body.detail], [502, 'acl_denied']);

  console.log('tool-policies.selftest: PASS');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
