'use strict';

const assert = require('assert');
const v = require('../gateway/testdata/hitl-approval.cases.json');
const { jcs, argsSha256, enforceMode, policyFor, publicKeys, verifyApproval, createJtiCache, uuidv7 } = require('./approval');

for (const c of v.jcs) {
  // `null` = readers that keep big integers must refuse; JSON.parse has already rounded it here.
  if (c.canonical !== null) assert.strictEqual(jcs(JSON.parse(c.json)), c.canonical);
}
assert.strictEqual(argsSha256(v.args), v.claims.args_sha256);
for (const c of v.verify) {
  const out = verifyApproval(c.token, { keys: publicKeys(c.public_keys), now: c.now, args: c.args, call: c.call });
  assert.strictEqual(out.error, c.expect, c.name);
}

for (const [value, mode] of [[undefined, 'off'], ['', 'off'], ['OFF', 'off'], ['0', 'off'], ['Shadow', 'shadow'], ['on', 'on'], ['1', 'on'], ['tru', 'on']]) {
  assert.strictEqual(enforceMode(value === undefined ? {} : { AURA_HITL_ENFORCE: value }), mode, String(value));
}

const ok = (tools) => ({ tool_policies: { status: 'ok', default: { mode: 'auto' }, tools } });
assert.strictEqual(policyFor(ok({}), 'a').mode, 'auto');
assert.strictEqual(policyFor(ok({ '*': { mode: 'required' } }), 'a').mode, 'required');
assert.strictEqual(policyFor(ok({ '*': { mode: 'deny' }, a: { mode: 'auto' } }), 'a').mode, 'auto');
assert.strictEqual(policyFor(ok({ a: { mode: 'odd' } }), 'a').mode, 'deny');
assert.strictEqual(policyFor(ok({}), 'constructor').mode, 'auto');
// "Could not read" is not "no policy".
for (const r of [null, {}, { tool_policies: { status: 'unavailable' } }, { tool_policies: { status: 'ok' } }]) {
  assert.strictEqual(policyFor(r, 'a'), null);
}

const claim = createJtiCache();
assert.deepStrictEqual([claim('j', 10, 1), claim('j', 10, 2), claim('j', 20, 11)], [true, false, true]);
assert.match(uuidv7(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
console.log('hitl approval.selftest: PASS');
