'use strict';

// Every local module the control-admin image runs (server + overlay migration CLI) must be
// COPY'd by services/control/Dockerfile. Walks relative require() calls from the entry points.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const ENTRIES = ['admin-entrypoint.js', 'overlay-migration.js'];

const copied = new Set(
  [...fs.readFileSync(path.join(DIR, 'Dockerfile'), 'utf8').matchAll(/services\/control\/([\w.-]+\.js)\b/g)].map(
    (m) => m[1],
  ),
);

const seen = new Set();
function walk(file) {
  if (seen.has(file)) return;
  seen.add(file);
  const src = fs.readFileSync(path.join(DIR, file), 'utf8');
  for (const [, rel] of src.matchAll(/require\('\.\/([\w.-]+?)(?:\.js)?'\)/g)) walk(`${rel}.js`);
}
ENTRIES.forEach(walk);

const missing = [...seen].filter((f) => !copied.has(f));
assert.deepStrictEqual(missing, [], `Dockerfile must COPY: ${missing.join(', ')}`);
console.log(`dockerfile-files selftest: PASS (${seen.size} modules)`);
