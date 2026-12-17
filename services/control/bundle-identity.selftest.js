'use strict';

// bundle-identity.md §2 — name = version lineage · agent owner.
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

// Input items are not compared across versions: bindings are keyed by source_meta.id.
assert.strictEqual(
  checkBundleIdentity({
    kind: 'mcp', owner: null,
    prior: [row({}, [{ name: 'token', type: 'string' }])],
    inputs: [{ name: 'token', type: 'number', secret: true }],
  }),
  null
);
assert.strictEqual(
  checkBundleIdentity({
    kind: 'agent', owner: ALICE,
    prior: [row({ owner_principal_id: ALICE }, [{ name: 'n', type: 'number' }])],
    inputs: [{ name: 'n', type: 'string' }],
  }),
  null
);

console.log('bundle-identity selftest OK');
