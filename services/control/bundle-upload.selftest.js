'use strict';

/**
 * The file of a registered version never changes. Runs against a stand-in object store; with
 * AURA_S3_ENDPOINT set it also runs against that store and AURA_TEST_PG_URL
 * (both throwaway: deploy/scripts/smoke-bundle-upload.sh).
 */

const assert = require('assert');
const crypto = require('crypto');
const { createAdminHandlers } = require('./admin-http');
const { presignPut, getObject } = require('../object-store/get-object');

const T = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const sum = (text) => 'sha256:' + crypto.createHash('sha256').update(text).digest('hex');

/** source_meta with its UNIQUE constraint, as far as registering needs it. */
function memoryDb() {
  const rows = [];
  const same = (r, p) => r.tenant_id === p[0] && r.kind === p[1] && r.name === p[2];
  return {
    async query(text, p = []) {
      if (/INSERT INTO source_meta/.test(text)) {
        const row = { id: p[0], tenant_id: p[1], kind: p[2], name: p[3], version: p[4], bundle_uri: p[7], checksum: p[8], status: 'pending' };
        if (rows.some((r) => same(r, [p[1], p[2], p[3]]) && r.version === row.version)) {
          throw Object.assign(new Error('duplicate'), { code: '23505' });
        }
        rows.push(row);
        return { rows: [row] };
      }
      if (/FROM source_meta/.test(text)) {
        return { rows: rows.filter((r) => same(r, p) && (!/version = \$4/.test(text) || r.version === p[3])) };
      }
      return { rows: [] };
    },
    setStatus: async (id, status) => {
      rows.find((r) => r.id === id).status = status;
    },
  };
}

/** An object store that honours the signed condition, like RustFS does. */
function memoryStore() {
  const files = new Map();
  const env = { AURA_S3_ENDPOINT: 'http://s3.test', AURA_S3_REGION: 'r', ACCESS_KEY_ID: 'k', ACCESS_SECRET_KEY: 's' };
  return {
    objectStore: { presignPut: async (o) => presignPut({ ...o, env }), getObject: async (uri) => files.get(uri) || null },
    async put(signed, body) {
      const uri = signed.upload_url.replace('http://s3.test/', 's3://');
      const signedNames = /SignedHeaders=([^,]+)/.exec(signed.headers.Authorization)[1].split(';');
      const once = signedNames.includes('if-none-match') && signed.headers['if-none-match'] === '*';
      if (once && files.has(uri)) return 412;
      files.set(uri, Buffer.from(body));
      return 200;
    },
  };
}

const liveStore = () => ({
  objectStore: { presignPut: async (o) => presignPut(o), getObject: async (uri, o) => getObject(uri, o) },
  put: async (signed, body) => (await fetch(signed.upload_url, { method: 'PUT', headers: signed.headers, body })).status,
});

async function scenario(db, store) {
  const { dispatch } = createAdminHandlers({
    client: db,
    objectStore: store.objectStore,
    authenticate: () => ({ ok: true, actor: 'ops' }),
  });
  const post = (path, body, tenant = T) =>
    dispatch({ method: 'POST', path, authorization: 'x', headers: { 'x-aura-tenant-id': tenant }, body });
  const address = async (version, name = 'demo') => {
    const r = await post('/v1/bundles/presign', { kind: 'mcp', name, version });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const register = (version, uri, text, name = 'demo', tenant = T) =>
    post('/v1/sources', { kind: 'mcp', name, version, entrypoint: 'main:factory', bundle_uri: uri, checksum: sum(text) }, tenant);
  const contentOf = async (uri) => String(await store.objectStore.getObject(uri, { tenantId: T }));

  // Two addresses for the same version, both handed out before it is registered.
  const one = await address('1');
  const late = await address('1');
  assert.notStrictEqual(one.bundle_uri, late.bundle_uri, 'every upload has its own path');
  assert.strictEqual(await store.put(one, 'original'), 200);
  const created = await register('1', one.bundle_uri, 'original');
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const file = created.body.source.bundle_uri;

  // The address used for the registered file, and the unused one.
  assert.strictEqual(await store.put(one, 'changed'), 412);
  assert.strictEqual(await store.put(late, 'changed'), 200);
  assert.strictEqual((await register('1', late.bundle_uri, 'changed')).status, 409);
  assert.strictEqual(await contentOf(file), 'original');

  // Registered in any state: refused before an address is handed out.
  for (const status of ['pending', 'active', 'retired']) {
    await db.setStatus(created.body.source.id, status);
    const r = await post('/v1/bundles/presign', { kind: 'mcp', name: 'demo', version: '1' });
    assert.deepStrictEqual([r.status, r.body.error, r.body.upload_url], [409, 'version_exists', undefined], status);
  }

  // The caller cannot choose the path, and a version can only be registered with its own.
  for (const uri of [file, `s3://aura-content/tenants/${T}/bundles/mcp/demo/2`]) {
    const r = await post('/v1/bundles/presign', { kind: 'mcp', name: 'demo', version: '2', bundle_uri: uri });
    assert.deepStrictEqual([r.status, r.body.error], [400, 'bundle_uri_not_allowed']);
  }
  const two = await address('2');
  for (const uri of [
    file,
    one.bundle_uri,
    `s3://aura-content/tenants/${T}/bundles/mcp/demo/2`,
    `${two.bundle_uri}/x`,
    two.bundle_uri.replace(T, OTHER),
  ]) {
    const r = await register('2', uri, 'original');
    assert.deepStrictEqual([r.status, r.body.error], [400, 'bundle_uri_invalid'], uri);
  }
  for (const version of ['../1', 'a?b']) {
    const r = await post('/v1/bundles/presign', { kind: 'mcp', name: 'demo', version });
    assert.strictEqual(r.status, 400, version);
  }

  // The same version registered several times at once: one wins, and its file is what it registered.
  const texts = ['a', 'b', 'c', 'd', 'e'].map((x) => `content ${x}`);
  const results = await Promise.all(
    texts.map(async (text) => {
      const signed = await address('3');
      assert.strictEqual(await store.put(signed, text), 200);
      return register('3', signed.bundle_uri, text);
    })
  );
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409]);
  const won = results.find((r) => r.status === 201).body.source;
  assert.strictEqual(sum(await contentOf(won.bundle_uri)), won.checksum);

  // One address used several times at once: exactly one upload is kept.
  const shared = await address('4');
  const puts = await Promise.all(texts.map((text) => store.put(shared, text)));
  assert.deepStrictEqual(puts.slice().sort(), [200, 412, 412, 412, 412]);
  assert.strictEqual(await contentOf(shared.bundle_uri), texts[puts.indexOf(200)]);

  // An upload that was never registered does not block another try.
  const again = await address('4');
  assert.strictEqual(await store.put(again, 'retry'), 200);
  assert.strictEqual((await register('4', again.bundle_uri, 'retry')).status, 201);
}

async function live() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.AURA_TEST_PG_URL, max: 10 });
  pool.setStatus = async (id, status) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [T]);
      const r = await c.query('UPDATE source_meta SET status = $2 WHERE id = $1', [id, status]);
      assert.strictEqual(r.rowCount, 1);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
  };
  await scenario(pool, liveStore());

  // A version registered before every upload had its own path: still activates and downloads.
  const { withTenantTx } = require('./tenant-tx');
  const uri = `s3://aura-content/tenants/${T}/bundles/mcp/old/1`;
  const store = liveStore();
  assert.strictEqual(await store.put(presignPut({ bundle_uri: uri, tenant_id: T }), 'old file'), 200);
  const id = crypto.randomUUID();
  await withTenantTx(pool, T, (c) =>
    c.query(
      `INSERT INTO source_meta (id, tenant_id, kind, name, version, entrypoint, bundle_uri, checksum, status)
       VALUES ($1, $2, 'mcp', 'old', '1', 'main:factory', $3, $4, 'pending')`,
      [id, T, uri, sum('old file')]
    )
  );
  const { dispatch } = createAdminHandlers({
    client: pool,
    objectStore: store.objectStore,
    authenticate: () => ({ ok: true, actor: 'ops' }),
  });
  const call = (method, path, body) =>
    dispatch({ method, path, authorization: 'x', headers: { 'x-aura-tenant-id': T }, body });
  assert.strictEqual((await call('POST', `/v1/sources/${id}/activate`)).status, 200);
  const got = await call('GET', `/v1/sources/${id}/bundle`);
  assert.strictEqual(Buffer.from(got.body.content_base64, 'base64').toString(), 'old file');
  assert.strictEqual((await call('POST', '/v1/bundles/presign', { kind: 'mcp', name: 'old', version: '1' })).status, 409);
  const next = await call('POST', '/v1/bundles/presign', { kind: 'mcp', name: 'old', version: '2' });
  assert.strictEqual(await store.put(next.body, 'next'), 200);
  await pool.end();
}

(async () => {
  await scenario(memoryDb(), memoryStore());
  const real = Boolean(process.env.AURA_S3_ENDPOINT && process.env.AURA_TEST_PG_URL);
  if (real) await live();
  console.log(`bundle-upload.selftest: PASS${real ? ' (with PostgreSQL and RustFS)' : ''}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
