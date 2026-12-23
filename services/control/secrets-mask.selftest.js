'use strict';

const assert = require('assert');
const { MASK, maskSecrets } = require('./secrets-mask');

const input = {
  api_key: 'a', Password: 'b', secrets: { x: 1 },
  cfg: { token: 'c', ok: 1 },
  list: [{ authorization: 'd', label: 'safe' }],
  tenant_id: 't1', token_count: 3, none: null,
};
assert.deepStrictEqual(maskSecrets(input), {
  api_key: MASK, Password: MASK, secrets: MASK,
  cfg: { token: MASK, ok: 1 },
  list: [{ authorization: MASK, label: 'safe' }],
  tenant_id: 't1', token_count: 3, none: null,
});
assert.strictEqual(input.cfg.token, 'c', 'input is not changed');
console.log('secrets-mask.selftest: PASS');
