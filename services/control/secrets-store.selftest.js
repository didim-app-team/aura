'use strict';

const assert = require('assert');
const {
  createMemorySecretsStore,
  createK8sSecretsStore,
  toSecretsRef,
} = require('./secrets-store');

async function main() {
  assert.strictEqual(toSecretsRef('aura-naver-search'), 'k8s:secret/aura-naver-search');

  const store = createMemorySecretsStore();
  const created = await store.upsert({
    name: 'aura-demo',
    data: { a: '1', b: '2' },
  });
  assert.deepStrictEqual(created.keys, ['a', 'b']);
  assert.strictEqual(created.secrets_ref, 'k8s:secret/aura-demo');
  assert.strictEqual(created.a, undefined);

  const merged = await store.upsert({
    name: 'aura-demo',
    data: { a: '', c: '3' },
    merge: true,
  });
  assert.deepStrictEqual(merged.keys.sort(), ['a', 'b', 'c']);

  const listed = await store.list();
  assert.ok(listed.every((i) => !('data' in i) && Array.isArray(i.keys)));

  let threw = false;
  try {
    await store.upsert({ name: 'Bad', data: { a: '1' } });
  } catch (err) {
    threw = err.code === 'INVALID_SECRET_NAME';
  }
  assert.ok(threw);

  // K8s adapter with injectable request — never leaks values in list/upsert result.
  const fakeDb = {
    'aura-x': {
      metadata: {
        name: 'aura-x',
        resourceVersion: '1',
        labels: {},
      },
      data: { tok: Buffer.from('hidden', 'utf8').toString('base64') },
      type: 'Opaque',
    },
  };
  const k8s = createK8sSecretsStore({
    namespace: 'default',
    tokenPath: '/dev/null',
    requestImpl: async (method, url, _headers, body) => {
      const u = new URL(url);
      if (method === 'GET' && u.pathname.endsWith('/secrets') && u.search.includes('labelSelector')) {
        return {
          status: 200,
          text: JSON.stringify({
            items: Object.values(fakeDb).map((s) => ({
              metadata: s.metadata,
              data: s.data,
              type: s.type,
            })),
          }),
        };
      }
      const nameMatch = u.pathname.match(/\/secrets\/([^/]+)$/);
      if (method === 'GET' && nameMatch) {
        const name = decodeURIComponent(nameMatch[1]);
        if (!fakeDb[name]) return { status: 404, text: JSON.stringify({ reason: 'NotFound' }) };
        return { status: 200, text: JSON.stringify(fakeDb[name]) };
      }
      if (method === 'PUT' && nameMatch) {
        const name = decodeURIComponent(nameMatch[1]);
        fakeDb[name] = {
          metadata: { ...body.metadata, resourceVersion: '2' },
          data: body.data,
          type: body.type,
        };
        return { status: 200, text: JSON.stringify(fakeDb[name]) };
      }
      if (method === 'POST' && u.pathname.endsWith('/secrets')) {
        fakeDb[body.metadata.name] = {
          metadata: { ...body.metadata, resourceVersion: '1' },
          data: body.data,
          type: body.type,
        };
        return { status: 201, text: JSON.stringify(fakeDb[body.metadata.name]) };
      }
      return { status: 500, text: '{}' };
    },
  });

  // Bypass missing token by stubbing fs via requestImpl only — token read still happens.
  // Use a temp token file instead:
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tokenFile = path.join(os.tmpdir(), `aura-sa-token-${process.pid}`);
  fs.writeFileSync(tokenFile, 'tok');
  const k8s2 = createK8sSecretsStore({
    namespace: 'default',
    tokenPath: tokenFile,
    caPath: '/nonexistent',
    host: 'https://k8s.test',
    requestImpl: async (method, url, _headers, body) => {
      const u = new URL(url);
      if (method === 'GET' && u.pathname.endsWith('/secrets') && u.search.includes('labelSelector')) {
        return {
          status: 200,
          text: JSON.stringify({
            items: [
              {
                metadata: { name: 'aura-x' },
                data: { tok: Buffer.from('hidden', 'utf8').toString('base64') },
              },
            ],
          }),
        };
      }
      if (method === 'GET' && u.pathname.endsWith('/secrets/aura-y')) {
        return { status: 404, text: JSON.stringify({ reason: 'NotFound' }) };
      }
      if (method === 'POST' && u.pathname.endsWith('/secrets')) {
        assert.strictEqual(body.metadata.labels['aura.secret/managed'], 'true');
        assert.ok(!JSON.stringify(body).includes('hidden'));
        return {
          status: 201,
          text: JSON.stringify({
            metadata: body.metadata,
            data: body.data,
          }),
        };
      }
      return { status: 500, text: '{}' };
    },
  });

  const items = await k8s2.list();
  assert.strictEqual(items.length, 1);
  assert.deepStrictEqual(items[0].keys, ['tok']);
  assert.ok(!JSON.stringify(items).includes('hidden'));

  const createdK8s = await k8s2.upsert({
    name: 'aura-y',
    data: { n: 'new' },
  });
  assert.strictEqual(createdK8s.secrets_ref, 'k8s:secret/aura-y');
  assert.ok(!JSON.stringify(createdK8s).includes('new'));

  // Input-secrets namespace: ns-qualified refs, labels, selector, meta, remove.
  const calls = [];
  const k8s3 = createK8sSecretsStore({
    namespace: 'aura-mcp-secrets',
    tokenPath: tokenFile,
    caPath: '/nonexistent',
    host: 'https://k8s.test',
    requestImpl: async (method, url, _headers, body) => {
      const u = new URL(url);
      calls.push([method, u.pathname + u.search]);
      if (method === 'GET' && u.pathname.endsWith('/secrets')) {
        assert.ok(u.search.includes(encodeURIComponent('aura.secret/scope=shared')));
        return { status: 200, text: JSON.stringify({ items: [] }) };
      }
      if (method === 'GET' && u.pathname.endsWith('/secrets/aus-1')) {
        return {
          status: 200,
          text: JSON.stringify({
            metadata: { name: 'aus-1', labels: { 'aura.secret/scope': 'personal' } },
            data: { value: Buffer.from('v').toString('base64') },
          }),
        };
      }
      if (method === 'GET') return { status: 404, text: '{}' };
      if (method === 'POST') {
        assert.strictEqual(body.metadata.labels['aura.secret/scope'], 'personal');
        return { status: 201, text: JSON.stringify(body) };
      }
      if (method === 'DELETE' && u.pathname.endsWith('/secrets/aus-1')) {
        return { status: 200, text: '{}' };
      }
      if (method === 'DELETE') return { status: 404, text: '{}' };
      return { status: 500, text: '{}' };
    },
  });
  await k8s3.list({ labels: { 'aura.secret/scope': 'shared' } });
  const meta = await k8s3.meta('aus-1');
  assert.deepStrictEqual(meta.keys, ['value']);
  assert.strictEqual(meta.labels['aura.secret/scope'], 'personal');
  assert.ok(!JSON.stringify(meta).includes('"v"'));
  assert.strictEqual(await k8s3.meta('nope'), null);
  const createdNs = await k8s3.upsert({
    name: 'aus-2',
    data: { value: 'x' },
    labels: { 'aura.secret/scope': 'personal' },
  });
  assert.strictEqual(createdNs.secrets_ref, 'k8s:secret/aura-mcp-secrets/aus-2');
  await k8s3.remove('aus-1');
  await k8s3.remove('gone'); // 404 ignored
  assert.ok(calls.some(([m, p]) => m === 'DELETE' && p.endsWith('/aus-1')));

  // Memory store parity (selftests of inputs-admin use it).
  const mem2 = createMemorySecretsStore({}, { namespace: 'aura-mcp-secrets' });
  const m1 = await mem2.upsert({ name: 'aus-m', data: { value: 'x' }, labels: { a: 'b' } });
  assert.strictEqual(m1.secrets_ref, 'k8s:secret/aura-mcp-secrets/aus-m');
  assert.deepStrictEqual((await mem2.meta('aus-m')).labels, { a: 'b' });
  assert.strictEqual((await mem2.list({ labels: { a: 'c' } })).length, 0);
  assert.strictEqual((await mem2.list({ labels: { a: 'b' } })).length, 1);
  await mem2.remove('aus-m');
  assert.strictEqual(await mem2.meta('aus-m'), null);

  fs.unlinkSync(tokenFile);
  console.log('secrets-store.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
