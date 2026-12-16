'use strict';

const assert = require('assert');
const fixture = require('./testdata/select-inputs.cases.json');
const {
  parseSecretRef,
  createK8sSecretReader,
  selectInputs,
  defaultTokenDir,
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
      bindings: c.bindings,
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
