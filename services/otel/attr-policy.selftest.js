'use strict';

// Shared Node·Rust·Python parity cases: testdata/attr-policy.json.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  MAX_CONTENT_CHARS,
  sanitizeAttributes,
  assertSafeAttributes,
} = require('./attributes');
const { MASK } = require('./mask');

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'testdata', 'attr-policy.json'), 'utf8'),
);

function expand(value) {
  if (value && typeof value === 'object' && Array.isArray(value.$repeat)) {
    const [unit, count] = value.$repeat;
    return unit.repeat(count);
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v)]));
  }
  return value;
}

function main() {
  assert.strictEqual(MASK, fixture.mask);
  assert.strictEqual(MAX_CONTENT_CHARS, fixture.max_content_chars);

  for (const c of fixture.cases) {
    const input = expand(c.input);
    const opts = { captureContent: c.capture_content };
    if (c.mode === 'sanitize') {
      assert.deepStrictEqual(sanitizeAttributes(input, opts), expand(c.expect), c.name);
    } else if (c.error) {
      assert.throws(() => assertSafeAttributes(input, opts), (err) => {
        assert.strictEqual(err.message, c.error, c.name);
        return true;
      });
    } else {
      assert.deepStrictEqual(assertSafeAttributes(input, opts), expand(c.expect), c.name);
    }
  }

  console.log(`attr-policy.selftest: PASS (${fixture.cases.length} cases)`);
}

main();
