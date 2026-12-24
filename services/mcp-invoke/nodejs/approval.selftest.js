'use strict';

/** Second check of tool approval (hitl-approval.md §5) through the real handler. */

const assert = require('assert');
const crypto = require('crypto');
const { invokeToolOnce, handleRpc } = require('./handler');
const { argsSha256, createJtiCache } = require('../../hitl/approval');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
const kid = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
const principal = { id: 'user-1', tenant_id: '11111111-1111-1111-1111-111111111111' };

function proof(over) {
  const iat = Math.floor(Date.now() / 1000);
  const claims = {
    v: 1, kid, tid: principal.tenant_id, server: 'mail', version: '1', tool: 'send', args_sha256: argsSha256({ to: 'a' }),
    decision: 'approve', iat, exp: iat + 120, jti: crypto.randomUUID(), ...over,
  };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${crypto.sign(null, Buffer.from(body), privateKey).toString('base64url')}`;
}

async function call({ enforce = 'on', mode = 'required', req, tool_policies: tp }) {
  const events = [];
  let ran = 0;
  const deps = {
    hitlEnforce: enforce,
    hitlPublicKeys: raw.toString('base64'),
    claimJti: call.jti,
    resolve: async () => ({ cfg: {}, tool_policies: tp || { status: 'ok', tools: { send: { mode } } } }),
    runTool: async () => (ran += 1, { sent: true }),
    listTools: async () => ({ tools: [{ name: 'send' }] }),
    publishEvent: async (e) => events.push(e),
  };
  const full = { server: 'mail', version: '1', tool: 'send', arguments: { to: 'a' }, principal, ...req };
  let error = null;
  try {
    await invokeToolOnce(full, deps);
  } catch (e) {
    error = e.message;
  }
  return { error, ran, events, rpc: () => handleRpc(full, deps) };
}
call.jti = createJtiCache();

(async () => {
  let r = await call({});
  assert.deepStrictEqual([r.error, r.ran], ['approval_required', 0]);
  assert.strictEqual(r.events[0].type, 'aura.events.mcp.tool.approval_denied');
  assert.strictEqual(r.events[0].payload.reason, 'approval_required');
  const rpc = await r.rpc();
  assert.strictEqual(rpc.status, 403);
  assert.strictEqual(JSON.parse(rpc.body).error, 'approval_required');

  const approval = proof();
  r = await call({ req: { approval } });
  assert.deepStrictEqual([r.error, r.ran, r.events.length], [null, 1, 0]);
  r = await call({ req: { approval } });
  assert.deepStrictEqual([r.error, r.ran], ['approval_invalid', 0], 'one use per pod');
  // The proof is for these arguments and this tenant only.
  r = await call({ req: { approval: proof(), arguments: { to: 'b' } } });
  assert.deepStrictEqual([r.error, r.ran], ['approval_invalid', 0]);
  r = await call({ req: { approval: proof({ tid: 'other' }) } });
  assert.strictEqual(r.error, 'approval_invalid');
  r = await call({ mode: 'deny', req: { approval: proof() } });
  assert.strictEqual(r.error, 'tool_denied_by_policy');
  r = await call({ tool_policies: { status: 'unavailable' } });
  assert.deepStrictEqual([r.error, r.ran], ['approval_policy_unavailable', 0]);
  r = await call({ mode: 'auto' });
  assert.deepStrictEqual([r.error, r.ran], [null, 1]);
  r = await call({ req: { action: 'list' } });
  assert.strictEqual(r.error, null);

  r = await call({ enforce: 'off' });
  assert.deepStrictEqual([r.error, r.ran, r.events.length], [null, 1, 0]);
  // shadow reports every call that would be refused, also one that claims to come from a run.
  r = await call({ enforce: 'shadow' });
  assert.deepStrictEqual([r.error, r.ran, r.events[0].payload.enforce], [null, 1, 'shadow']);
  r = await call({ enforce: 'shadow', req: { run_id: 'run-1' }, tool_policies: { status: 'unavailable' } });
  assert.deepStrictEqual([r.error, r.ran, r.events.length], [null, 1, 1]);
  assert.deepStrictEqual([r.events[0].payload.run_id, r.events[0].payload.reason], ['run-1', 'approval_policy_unavailable']);
  // The id of agent_invoke's own report: the stream and the audit table keep one of the two.
  const id = '019b0000-0000-7000-8000-000000000001';
  r = await call({ enforce: 'shadow', req: { run_id: 'run-1', hitl_event_id: id } });
  assert.strictEqual(r.events[0].id, id);
  r = await call({ enforce: 'shadow', req: { hitl_event_id: 'not an id' } });
  assert.match(r.events[0].id, /^[0-9a-f-]{36}$/);
  r = await call({ req: { hitl_event_id: id } });
  assert.notStrictEqual(r.events[0].id, id, 'nobody can hide a refusal behind another event');
  console.log('mcp-invoke approval.selftest: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
