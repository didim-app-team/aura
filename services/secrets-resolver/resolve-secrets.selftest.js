'use strict';

const assert = require('assert');
const path = require('path');
const { parseK8sSecretRef, resolveSecrets } = require('./resolve-secrets');

function testParse() {
  assert.deepStrictEqual(parseK8sSecretRef('k8s:secret/aura-naver-search'), {
    name: 'aura-naver-search',
    namespace: 'default',
  });
  assert.strictEqual(parseK8sSecretRef('secret://demo'), null);
  assert.strictEqual(parseK8sSecretRef('k8s:secret/'), null);
  assert.strictEqual(parseK8sSecretRef('k8s:secret/a/b'), null);
  assert.strictEqual(parseK8sSecretRef(null), null);
}

function testPassThroughAndMap() {
  assert.strictEqual(resolveSecrets('secret://demo'), 'secret://demo');
  assert.strictEqual(resolveSecrets(null), null);
  assert.deepStrictEqual(resolveSecrets({ client_id: 'x' }), { client_id: 'x' });
}

function testMountResolve() {
  const files = {
    [path.join('/secrets', 'default', 'aura-naver-search', 'client_id')]: 'id-lab',
    [path.join('/secrets', 'default', 'aura-naver-search', 'client_secret')]:
      'sec-lab',
  };
  const map = resolveSecrets('k8s:secret/aura-naver-search', {
    mountRoot: '/secrets',
    readdir: () => ['client_id', 'client_secret'],
    readFile: (p) => {
      if (!(p in files)) throw new Error('missing');
      return files[p];
    },
  });
  assert.deepStrictEqual(map, {
    client_id: 'id-lab',
    client_secret: 'sec-lab',
  });
}

function testFailures() {
  assert.throws(
    () => resolveSecrets('k8s:secret/Bad_Name!'),
    (e) => e && e.code === 'secrets_ref_unsupported',
  );
  assert.throws(
    () =>
      resolveSecrets('k8s:secret/aura-naver-search', {
        readdir: () => {
          throw new Error('enoent');
        },
      }),
    (e) => e && e.code === 'secrets_unresolved',
  );
}

testParse();
testPassThroughAndMap();
testMountResolve();
testFailures();
console.log('resolve-secrets.selftest: PASS');
