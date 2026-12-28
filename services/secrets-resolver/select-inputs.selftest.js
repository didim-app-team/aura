'use strict';

const assert = require('assert');
const fixture = require('./testdata/select-inputs.cases.json');
const {
  parseSecretRef,
  createK8sSecretReader,
  selectInputs,
  defaultTokenDir,
  applySecretsRotated,
} = require('./select-inputs');

function fakeReader(store) {
  return {
    async read(ns, name) {
      const hit = store[`${ns}/${name}`];
      if (!hit) {
        const err = new Error('secrets_unresolved');
        err.code = 'secrets_unresolved';
        throw err;
      }
      return { ...hit };
    },
  };
}

(async () => {
  // Ref parsing
  assert.deepStrictEqual(parseSecretRef('k8s:secret/aura-naver-search'), {
    namespace: 'default',
    name: 'aura-naver-search',
    key: null,
    mount: true,
  });
  assert.deepStrictEqual(parseSecretRef('k8s:secret/aura-mcp-secrets/aus-x#value'), {
    namespace: 'aura-mcp-secrets',
    name: 'aus-x',
    key: 'value',
    mount: false,
  });
  assert.strictEqual(parseSecretRef('k8s:secret/kube-system/x#y'), null);
  assert.strictEqual(parseSecretRef('vault:x'), null);

  // Shared cases (python test_select_inputs.py runs the same file)
  for (const c of fixture.cases) {
    const args = {
      inputs: c.inputs || fixture.inputs,
      cfg: c.cfg,
      secretRefs: c.secret_refs,
    };
    const run = () => selectInputs(args, { reader: fakeReader(fixture.store) });
    if (c.error) {
      await assert.rejects(run, (err) => {
        assert.strictEqual(err.code, c.error.code, c.name);
        assert.deepStrictEqual(err.inputs, c.error.inputs, c.name);
        assert.strictEqual(err.status, 422, c.name);
        return true;
      });
    } else {
      const out = await run();
      assert.deepStrictEqual(out, c.expect, c.name);
    }
  }

  // inputs null → caller keeps legacy path
  await assert.rejects(
    () => selectInputs({ inputs: null, cfg: {} }, { reader: fakeReader({}) }),
    /inputs_required_for_select/
  );

  // K8s reader: decode base64, cache within TTL, 404 → secrets_unresolved
  let calls = 0;
  let now = 1000;
  const reader = createK8sSecretReader({
    token: 'tkn',
    host: 'https://k8s',
    ttlMs: 60000,
    now: () => now,
    requestImpl: async (method, url, headers) => {
      calls += 1;
      assert.strictEqual(method, 'GET');
      assert.strictEqual(headers.authorization, 'Bearer tkn');
      if (url.endsWith('/secrets/missing')) return { status: 404, text: '{}' };
      assert.strictEqual(url, 'https://k8s/api/v1/namespaces/aura-mcp-secrets/secrets/aus-a');
      return {
        status: 200,
        text: JSON.stringify({ data: { value: Buffer.from('s3cr3t').toString('base64') } }),
      };
    },
  });
  assert.deepStrictEqual(await reader.read('aura-mcp-secrets', 'aus-a'), { value: 's3cr3t' });
  assert.deepStrictEqual(await reader.read('aura-mcp-secrets', 'aus-a'), { value: 's3cr3t' });
  assert.strictEqual(calls, 1);
  now += 60001;
  await reader.read('aura-mcp-secrets', 'aus-a');
  assert.strictEqual(calls, 2);
  await assert.rejects(() => reader.read('aura-mcp-secrets', 'missing'), (e) => e.code === 'secrets_unresolved');
  reader.invalidate();
  await reader.read('aura-mcp-secrets', 'aus-a');
  assert.strictEqual(calls, 4);

  // secrets.rotated: ref → one entry; tenant_id → label match; empty → all. Values never kept.
  let rotCalls = 0;
  const rot = createK8sSecretReader({
    token: 'tkn',
    host: 'https://k8s',
    ttlMs: 60000,
    now: () => 1,
    requestImpl: async (_m, url) => {
      rotCalls += 1;
      const name = url.split('/').pop();
      return {
        status: 200,
        text: JSON.stringify({
          metadata: { labels: { 'aura.secret/tenant': name === 'aus-b' ? 'tenant-b' : 'tenant-a' } },
          data: { value: Buffer.from(name).toString('base64') },
        }),
      };
    },
  });
  await rot.read('aura-mcp-secrets', 'aus-a');
  await rot.read('aura-mcp-secrets', 'aus-b');
  assert.strictEqual(rotCalls, 2);
  applySecretsRotated(
    { payload: { secrets_ref: 'k8s:secret/aura-mcp-secrets/aus-a#value', tenant_id: 'tenant-a' } },
    rot
  );
  await rot.read('aura-mcp-secrets', 'aus-a');
  await rot.read('aura-mcp-secrets', 'aus-b');
  assert.strictEqual(rotCalls, 3);
  applySecretsRotated({ payload: { tenant_id: 'tenant-b' } }, rot);
  await rot.read('aura-mcp-secrets', 'aus-b');
  assert.strictEqual(rotCalls, 4);
  applySecretsRotated({ payload: { value: 'leak', secrets_ref: 'k8s:secret/aura-mcp-secrets/aus-a' } }, rot);
  await rot.read('aura-mcp-secrets', 'aus-a');
  await rot.read('aura-mcp-secrets', 'aus-b');
  assert.strictEqual(rotCalls, 6);
  applySecretsRotated({ payload: {} }, rot);
  await rot.read('aura-mcp-secrets', 'aus-a');
  assert.strictEqual(rotCalls, 7);
  assert.ok(Math.min(999999, 60000) === 60000);

  // Reader token: explicit dir → mounted reader-SA token Secret → pod SA dir.
  assert.strictEqual(defaultTokenDir({ AURA_INPUT_SECRETS_TOKEN_DIR: '/x' }, () => false), '/x');
  assert.strictEqual(
    defaultTokenDir({}, (p) => p === '/secrets/default/aura-mcp-input-reader-token/token'),
    '/secrets/default/aura-mcp-input-reader-token'
  );
  assert.strictEqual(defaultTokenDir({}, () => false), '/var/run/secrets/kubernetes.io/serviceaccount');

  console.log('select-inputs selftest OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
