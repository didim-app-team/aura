'use strict';

// bundle-identity.md §2 — name = version lineage · agent owner · input contract continuity.
const assert = require('assert');
const { checkBundleIdentity } = require('./bundle-identity');

const ALICE = 'alice';
const BOB = 'bob';

function row(config, inputs) {
  return { config, inputs };
}

// First version of a name: nothing to compare.
assert.strictEqual(checkBundleIdentity({ kind: 'agent', owner: ALICE, inputs: null, prior: [] }), null);

// Agent: same owner may add versions; a different owner may not.
const aliceRows = [row({ owner_principal_id: ALICE }, null)];
assert.strictEqual(checkBundleIdentity({ kind: 'agent', owner: ALICE, inputs: null, prior: aliceRows }), null);
const taken = checkBundleIdentity({ kind: 'agent', owner: BOB, inputs: null, prior: aliceRows });
assert.deepStrictEqual(taken, { status: 409, body: { error: 'name_taken' } });

// Tenant-owned agent (no owner) ≠ personal owner, both ways.
const tenantRows = [row({}, null)];
assert.strictEqual(checkBundleIdentity({ kind: 'agent', owner: null, inputs: null, prior: tenantRows }), null);
assert.strictEqual(checkBundleIdentity({ kind: 'agent', owner: ALICE, inputs: null, prior: tenantRows }).body.error, 'name_taken');
assert.strictEqual(checkBundleIdentity({ kind: 'agent', owner: null, inputs: null, prior: aliceRows }).body.error, 'name_taken');

// Config stored as JSON text is accepted too.
assert.strictEqual(
  checkBundleIdentity({ kind: 'agent', owner: BOB, inputs: null, prior: [row(JSON.stringify({ owner_principal_id: ALICE }), null)] }).body.error,
  'name_taken'
);

// MCP: owner is the tenant — any admin may add versions.
assert.strictEqual(checkBundleIdentity({ kind: 'mcp', owner: null, inputs: null, prior: aliceRows }), null);

// Input contract: same name must keep type and secret.
const v1 = [
  { name: 'api_base', type: 'url' },
  { name: 'token', type: 'string', secret: true, user_editable: true },
];
const priorMcp = [row({}, v1)];
// Unchanged, plus allowed changes: required/label/user_editable flips, new item, removed item.
assert.strictEqual(
  checkBundleIdentity({
    kind: 'mcp', owner: null, prior: priorMcp,
    inputs: [
      { name: 'token', type: 'string', secret: true, required: true, label: 'Token' },
      { name: 'workspace', type: 'string' },
    ],
  }),
  null
);
// type changed
const typeChanged = checkBundleIdentity({
  kind: 'mcp', owner: null, prior: priorMcp,
  inputs: [{ name: 'api_base', type: 'string' }, { name: 'token', type: 'string', secret: true }],
});
assert.deepStrictEqual(typeChanged, { status: 400, body: { error: 'input_contract_changed', inputs: ['api_base'] } });
// secret flag changed (missing secret = false)
const secretChanged = checkBundleIdentity({
  kind: 'mcp', owner: null, prior: priorMcp,
  inputs: [{ name: 'token', type: 'string' }],
});
assert.deepStrictEqual(secretChanged.body, { error: 'input_contract_changed', inputs: ['token'] });
// Default type is string on both sides.
assert.strictEqual(
  checkBundleIdentity({ kind: 'mcp', owner: null, prior: [row({}, [{ name: 'x' }])], inputs: [{ name: 'x', type: 'string' }] }),
  null
);

// Every past version counts, not only the latest: v1 token:string → v2 drops it → v3 token secret.
const history = [
  row({}, [{ name: 'other', type: 'string' }]), // v2 (latest)
  row({}, [{ name: 'token', type: 'string' }]), // v1
];
assert.deepStrictEqual(
  checkBundleIdentity({ kind: 'mcp', owner: null, prior: history, inputs: [{ name: 'token', type: 'string', secret: true }] }).body.inputs,
  ['token']
);
// Legacy rows without inputs (NULL / JSON text) are fine.
assert.strictEqual(
  checkBundleIdentity({ kind: 'mcp', owner: null, prior: [row({}, null), row({}, JSON.stringify(v1))], inputs: v1 }),
  null
);
// Owner mismatch is reported before contract.
assert.strictEqual(
  checkBundleIdentity({
    kind: 'agent', owner: BOB, prior: [row({ owner_principal_id: ALICE }, [{ name: 'n', type: 'number' }])],
    inputs: [{ name: 'n', type: 'string' }],
  }).body.error,
  'name_taken'
);

console.log('bundle-identity selftest OK');
