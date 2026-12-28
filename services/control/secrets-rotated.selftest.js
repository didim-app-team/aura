'use strict';

const assert = require('assert');
const {
  ROTATED_SUBJECT,
  buildRotatedEvent,
  payloadHasSecretValue,
} = require('./secrets-rotated');

const TENANT = '11111111-1111-4111-8111-111111111111';

assert.strictEqual(ROTATED_SUBJECT, 'aura.events.control.secrets.rotated');

const ev = buildRotatedEvent({
  tenant_id: TENANT,
  secrets_ref: 'k8s:secret/aura-mcp-secrets/notion-admin',
  key: 'token',
});
assert.strictEqual(ev.type, ROTATED_SUBJECT);
assert.strictEqual(ev.tenant_id, TENANT);
assert.deepStrictEqual(ev.payload, {
  secrets_ref: 'k8s:secret/aura-mcp-secrets/notion-admin',
  key: 'token',
  tenant_id: TENANT,
});
assert.strictEqual(ev.payload.value, undefined);
assert.strictEqual(ev.payload.data, undefined);
assert.ok(!JSON.stringify(ev).includes('s3cret'));

assert.throws(
  () => buildRotatedEvent({ tenant_id: TENANT, secrets_ref: 'k8s:secret/x', value: 's3cret' }),
  /secrets_rotated_value_forbidden/
);
assert.strictEqual(payloadHasSecretValue({ data: { token: 'x' } }), true);
assert.strictEqual(payloadHasSecretValue({ secrets_ref: 'k8s:secret/x' }), false);

const scoped = buildRotatedEvent({ tenant_id: TENANT });
assert.deepStrictEqual(scoped.payload, { tenant_id: TENANT });
const all = buildRotatedEvent({});
assert.deepStrictEqual(all.payload, {});

console.log('secrets-rotated selftest OK');
