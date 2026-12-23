'use strict';

const assert = require('assert');
const { auditRow, handleMessage } = require('./hitl-audit');

const T = '11111111-1111-1111-1111-111111111111';
const event = (type, payload) => ({ id: '019b0000-0000-7000-8000-000000000001', type, tenant_id: T, occurred_at: '2026-12-23T00:00:00Z', payload });
const base = { run_id: 'run-1', tool_call_id: 'call-1', principal_id: 'user-1', tool: 'send', args_sha256: 'ab' };

for (const [type, payload, action, actor] of [
  ['aura.events.agent.hitl.requested', {}, 'hitl.requested', 'user-1'],
  ['aura.events.agent.hitl.decided', { decision: 'approve', decided_by: 'user-2' }, 'hitl.approved', 'user-2'],
  ['aura.events.agent.hitl.decided', { decision: 'edit', decided_by: 'user-2' }, 'hitl.edited', 'user-2'],
  ['aura.events.agent.hitl.decided', { decision: 'reject', decided_by: 'user-2' }, 'hitl.rejected', 'user-2'],
  ['aura.events.agent.hitl.expired', { reason: 'timeout' }, 'hitl.expired', 'system'],
  ['aura.events.mcp.tool.approval_denied', { reason: 'approval_required' }, 'hitl.bypass_denied', 'user-1'],
]) {
  const row = auditRow(event(type, { ...base, ...payload }));
  assert.deepStrictEqual([row.action, row.actor, row.resource_id], [action, actor, 'run-1/call-1']);
}
const leaky = auditRow(event('aura.events.agent.hitl.requested', { ...base, args: { to: 'a@x' }, comment: 'secret' }));
assert.deepStrictEqual(leaky.detail, { tool: 'send', args_sha256: 'ab', principal_id: 'user-1' });
assert.strictEqual(auditRow(event('aura.events.agent.hitl.decided', { ...base, decision: 'constructor', decided_by: 'x' })), null);
assert.strictEqual(auditRow(event('aura.events.agent.invoke.done', base)), null);
assert.strictEqual(auditRow(null), null);

async function deliver(data, fail) {
  const did = [];
  const queries = [];
  let released;
  const client = {
    on() {},
    removeListener() {},
    async query(text) {
      queries.push(text);
      if (fail && /INSERT/.test(text)) throw fail;
    },
    release: (err) => (released = err || 'clean'),
  };
  const msg = { subject: 's', seq: 1, data: Buffer.from(data), ack: () => did.push('ack'), nak: () => did.push('nak'), term: () => did.push('term') };
  await handleMessage(msg, { connect: async () => client });
  return { did, queries, released };
}

(async () => {
  const good = JSON.stringify(event('aura.events.agent.hitl.requested', base));
  const quiet = console.error;
  let r = await deliver(good);
  assert.deepStrictEqual(r.did, ['ack']);
  assert.strictEqual(r.queries.at(-1), 'COMMIT', 'ack only after the commit');
  assert.strictEqual(r.released, 'clean');
  console.error = () => {};
  assert.deepStrictEqual((await deliver('not json')).did, ['term']);
  r = await deliver(good, Object.assign(new Error('bad uuid'), { code: '22P02' }));
  assert.deepStrictEqual([r.did, r.released], [['term'], 'clean']);
  r = await deliver(good, new Error('connection lost'));
  assert.deepStrictEqual(r.did, ['nak']);
  assert.strictEqual(r.released.message, 'connection lost');
  console.error = quiet;
  console.log('hitl-audit.selftest: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
