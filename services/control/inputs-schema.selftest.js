'use strict';

const assert = require('assert');
const cases = require('./testdata/inputs-schema.cases.json');
const {
  inputCapabilities,
  assertInputCapabilities,
  validateInputs,
  validateInputValue,
  validateAdminValues,
  adminValueMissing,
} = require('./inputs-schema');

for (const c of cases.valid) {
  assert.doesNotThrow(() => validateInputs(c.inputs), c.name);
}
for (const c of cases.invalid) {
  assert.throws(
    () => validateInputs(c.inputs),
    (err) => err.code === c.error && err.status === 400 && typeof err.detail === 'string',
    c.name
  );
}
for (const c of cases.values) {
  const fn = () => validateInputValue(c.item, c.value);
  if (c.ok) assert.doesNotThrow(fn, JSON.stringify(c));
  else
    assert.throws(fn, (err) => err.code === 'input_value_invalid' && err.input === 'a', JSON.stringify(c));
}

const inputs = cases.valid[2].inputs;

// Admin values: secret items must never sit in config; secret_refs only for secret items.
assert.doesNotThrow(() =>
  validateAdminValues(inputs, { api_base: 'https://api.notion.com' }, {
    notion_token: 'k8s:secret/aura-mcp-secrets/notion#token',
  })
);
assert.throws(
  () => validateAdminValues(inputs, { notion_token: 'secret_plain' }, null),
  (err) => err.code === 'inputs_secret_in_config'
);
assert.throws(
  () => validateAdminValues(inputs, {}, { api_base: 'k8s:secret/aura-mcp-secrets/x#y' }),
  (err) => err.code === 'inputs_schema_invalid'
);
assert.throws(
  () => validateAdminValues(inputs, {}, { notion_token: 'vault:x' }),
  (err) => err.code === 'secrets_ref_unsupported'
);
assert.throws(
  () => validateAdminValues(inputs, { api_base: 'ftp://x' }, null),
  (err) => err.code === 'input_value_invalid'
);
assert.doesNotThrow(() => validateAdminValues(null, { anything: 1 }, null));
assert.throws(
  () => validateAdminValues(null, {}, { a: 'k8s:secret/aura-mcp-secrets/x#y' }),
  (err) => err.code === 'inputs_schema_invalid'
);

// Activate gate: locked required item without admin value.
assert.deepStrictEqual(adminValueMissing(inputs, {}, null), ['api_base']);
assert.deepStrictEqual(adminValueMissing(inputs, { api_base: 'https://a' }, null), []);
assert.deepStrictEqual(
  adminValueMissing(
    [{ name: 'k', type: 'string', secret: true, required: true }],
    {},
    { k: 'k8s:secret/aura-mcp-secrets/x#k' }
  ),
  []
);
assert.deepStrictEqual(
  adminValueMissing([{ name: 'k', type: 'string', secret: true, required: true }], {}, {}),
  ['k']
);
assert.deepStrictEqual(adminValueMissing(null, {}, null), []);

for (const c of cases.capabilities) {
  assert.deepStrictEqual(
    inputCapabilities(c.kind, c.runtime),
    { secret: c.secret, user_editable: c.user_editable },
    `${c.kind}/${c.runtime}`
  );
}
assert.doesNotThrow(() =>
  assertInputCapabilities([{ name: 'a', type: 'string', required: true }], null, 'agent', 'custom')
);
assert.throws(
  () => assertInputCapabilities([{ name: 'a', type: 'string', user_editable: true }], null, 'mcp', 'custom'),
  (e) => e.code === 'inputs_capability_unsupported' && e.inputs[0] === 'a'
);
assert.throws(
  () => assertInputCapabilities([], { k: 'k8s:secret/aura-mcp-secrets/x#k' }, 'agent', 'nodejs'),
  (e) => e.code === 'inputs_capability_unsupported' && e.inputs[0] === 'k'
);

console.log('inputs-schema selftest OK');
