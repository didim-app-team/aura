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
  // shadow reports callers that would be refused, except those agent_invoke already reported.
  r = await call({ enforce: 'shadow' });
  assert.deepStrictEqual([r.error, r.ran, r.events[0].payload.enforce], [null, 1, 'shadow']);
  r = await call({ enforce: 'shadow', req: { run_id: 'run-1' } });
  assert.deepStrictEqual([r.error, r.ran, r.events.length], [null, 1, 0]);
  console.log('mcp-invoke approval.selftest: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
