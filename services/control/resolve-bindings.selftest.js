'use strict';

const assert = require('assert');
const fixture = require('./testdata/resolve-bindings.cases.json');
const { bindingsFromRows, buildResolveResponse } = require('./resolve');
const { createPoolerLookup } = require('./pooler-lookup');

const TENANT = '11111111-1111-1111-1111-111111111111';

for (const c of fixture.cases) {
  assert.deepStrictEqual(bindingsFromRows(c.inputs, c.rows, fixture.namespace), c.expect, c.name);
}

const inputs = [{ name: 'token', type: 'string', secret: true, user_editable: true }];
const source = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  tenant_id: TENANT,
  kind: 'mcp',
  name: 'notion',
  version: '1.0.0',
  entrypoint: 'main:factory',
  function: null,
  bundle_uri: 's3://b',
  checksum: 'sha256:x',
  sig_uri: 's3://sig',
  config: { api_base: 'https://api.notion.com' },
  runtime: 'nodejs',
  status: 'active',
  inputs,
  secret_refs: { token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' },
  created_at: '2026-12-16T00:00:00.000Z',
};

(async () => {
  const calls = [];
  const client = {
    async query(text, params) {
      calls.push([text, params]);
      if (/FROM source_meta/.test(text)) return { rows: [source] };
      if (/FROM control_input_bindings/.test(text)) {
        return { rows: [{ input_name: 'token', value: null, k8s_name: 'aus-a' }] };
      }
      return { rows: [] };
    },
  };
  const lookup = createPoolerLookup(client);
  const rows = await lookup({
    tenant_id: TENANT,
    kind: 'mcp',
    name: 'notion',
    version: '1.0.0',
    principal: { id: 'user-1', tenant_id: TENANT },
  });
  const bindCall = calls.find(([t]) => /control_input_bindings/.test(t));
  assert.deepStrictEqual(bindCall[1], [TENANT, 'user-1', source.id]);
  assert.ok(/source_meta_id = \$3/.test(bindCall[0]), 'bindings keyed by version id');
  const done = buildResolveResponse(rows);
  assert.strictEqual(done.type, 'control.resolve.done');
  assert.strictEqual(done.inputs[0].name, 'token');
  assert.strictEqual(done.secret_refs.token, 'k8s:secret/aura-mcp-secrets/notion-admin#token');
  assert.deepStrictEqual(done.bindings, {
    token: { secret_ref: 'k8s:secret/aura-mcp-secrets/aus-a#value' },
  });
  assert.strictEqual(done.secrets, undefined);

  // Legacy source: no bindings query, null fields.
  const legacyCalls = [];
  const legacy = createPoolerLookup({
    async query(text, params) {
      legacyCalls.push(text);
      if (/FROM source_meta/.test(text)) return { rows: [{ ...source, inputs: null, secret_refs: null }] };
      return { rows: [] };
    },
  });
  const lr = await legacy({
    tenant_id: TENANT,
    kind: 'mcp',
    name: 'notion',
    version: '1.0.0',
    principal: { id: 'user-1', tenant_id: TENANT },
  });
  assert.ok(!legacyCalls.some((t) => /control_input_bindings/.test(t)));
  const ld = buildResolveResponse(lr);
  assert.strictEqual(ld.inputs, null);
  assert.strictEqual(ld.secret_refs, null);
  assert.strictEqual(ld.bindings, null);

  console.log('resolve-bindings selftest OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
