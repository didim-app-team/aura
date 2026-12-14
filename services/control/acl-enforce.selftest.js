'use strict';

const assert = require('assert');
const {
  enforceFromEnv,
  agentAllowed,
  mcpToolAllowed,
  filterSourcesForPrincipal,
  normalizeVisibility,
  platformTenantIdFromEnv,
  DEFAULT_PLATFORM_TENANT_ID,
} = require('./acl-enforce');

assert.strictEqual(enforceFromEnv({ AURA_ACL_ENFORCE: '1' }), true);
assert.strictEqual(enforceFromEnv({ AURA_ACL_ENFORCE: '0' }), false);
assert.strictEqual(enforceFromEnv({}), false);

assert.strictEqual(normalizeVisibility('public'), 'tenant');
assert.strictEqual(normalizeVisibility('tenant'), 'tenant');
assert.strictEqual(normalizeVisibility('global'), 'global');
assert.strictEqual(platformTenantIdFromEnv({}), DEFAULT_PLATFORM_TENANT_ID);

assert.strictEqual(
  agentAllowed('u', new Set(), { visibility: 'public' }, true),
  true
);
assert.strictEqual(
  agentAllowed('u', new Set(), { visibility: 'tenant' }, true),
  true
);
assert.strictEqual(
  agentAllowed('u', new Set(), { visibility: 'global' }, true),
  true
);
assert.strictEqual(
  agentAllowed('u', new Set(), { visibility: 'private', owner_principal: 'o' }, true),
  false
);
assert.strictEqual(
  agentAllowed('o', new Set(), { visibility: 'private', owner_principal: 'o' }, true),
  true
);

assert.strictEqual(
  mcpToolAllowed('u', new Set(['g1']), [{ group_id: 'g1' }], true),
  true
);
assert.strictEqual(mcpToolAllowed('u', new Set(), [], true), false);
assert.strictEqual(
  mcpToolAllowed('u', new Set(), [{ visibility: 'tenant' }], true),
  true
);
assert.strictEqual(
  mcpToolAllowed('u', new Set(), [{ visibility: 'global' }], true),
  true
);

const rows = [
  { id: 'a1', kind: 'agent', config: { visibility: 'private', owner_principal_id: 'owner' } },
  { id: 'a2', kind: 'agent', config: { visibility: 'public' } },
  { id: 'a3', kind: 'agent', config: { visibility: 'tenant' } },
];
const filtered = filterSourcesForPrincipal(rows, 'owner', new Set(), {}, true);
assert.strictEqual(filtered.length, 3);
const filteredOther = filterSourcesForPrincipal(rows, 'other', new Set(), {}, true);
assert.strictEqual(filteredOther.length, 2);

console.log('acl-enforce.selftest: PASS');
