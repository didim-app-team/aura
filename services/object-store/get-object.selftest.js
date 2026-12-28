'use strict';

const assert = require('assert');
const crypto = require('crypto');
const {
  getObject,
  getRefObject,
  sha256Prefixed,
  presignPut,
  presignPutRef,
  putRefObject,
  assertRefsUri,
} = require('./get-object');

const TENANT = '11111111-1111-4111-8111-111111111111';
const URI = `s3://aura-content/tenants/${TENANT}/bundles/mcp/demo/1/mod.js`;
const SECRET = 'lab-secret-not-for-logs';

function envOpts(extra) {
  return {
    endpoint: 'http://rustfs.aura.svc.cluster.local:9000',
    region: 'us-east-1',
    accessKeyId: 'lab-access',
    secretAccessKey: SECRET,
    tenantId: TENANT,
    ...extra,
  };
}

async function main() {
  const blob = Buffer.from('bundle-bytes');
  let calls = 0;
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    const got = await getObject(
      URI,
      envOpts({
        fetchImpl: async (url, init) => {
          calls += 1;
          assert.ok(String(url).includes(`/tenants/${TENANT}/bundles/`));
          assert.ok(!String(url).includes(SECRET));
          const auth = init.headers.Authorization || '';
          assert.ok(auth.startsWith('AWS4-HMAC-SHA256'));
          assert.ok(!auth.includes(SECRET));
          return { status: 200, body: blob };
        },
      }),
    );
    assert.ok(got.equals(blob));
    assert.strictEqual(sha256Prefixed(got), sha256Prefixed(blob));
    assert.strictEqual(calls, 1);
    assert.ok(!logs.join('\n').includes(SECRET));
  } finally {
    console.log = orig;
  }

  await assert.rejects(
    () =>
      getObject(
        `s3://aura-content/tenants/other/bundles/mcp/demo/1/mod.js`,
        envOpts({
          fetchImpl: async () => {
            throw new Error('fetch_should_not_run');
          },
        }),
      ),
    /bundle_uri_tenant_mismatch/,
  );

  await assert.rejects(
    () =>
      getObject(`s3://aura-pg/tenants/${TENANT}/bundles/mcp/demo/1/mod.js`, envOpts({
        fetchImpl: async () => {
          throw new Error('fetch_should_not_run');
        },
      })),
    /bundle_uri_tenant_mismatch/,
  );

  await assert.rejects(
    () =>
      getObject(URI, {
        tenantId: TENANT,
        env: {},
        fetchImpl: async () => {
          throw new Error('fetch_should_not_run');
        },
      }),
    /object_store_unconfigured/,
  );

  const errLogs = [];
  const origErr = console.error;
  console.error = (...args) => errLogs.push(args.join(' '));
  try {
    await getObject(URI, envOpts({ fetchImpl: async () => ({ status: 200, body: blob }) }));
  } finally {
    console.error = origErr;
  }
  assert.ok(!errLogs.join('\n').includes(SECRET));
  assert.ok(!crypto.createHash('sha256').update(SECRET).digest('hex').includes(' '));

  const signed = presignPut(
    envOpts({
      bundle_uri: URI,
      tenant_id: TENANT,
    })
  );
  assert.ok(signed.upload_url.includes('/aura-content/tenants/'));
  assert.equal(signed.bundle_uri, URI);
  assert.ok(signed.headers.Authorization);
  assert.equal(signed.headers['x-amz-content-sha256'], 'UNSIGNED-PAYLOAD');
  assert.equal(signed.headers['content-type'], 'application/octet-stream');
  assert.equal(signed.headers['if-none-match'], '*');
  assert.match(signed.headers.Authorization, /SignedHeaders=[^,]*if-none-match/, 'the condition is signed');

  const refUri = `s3://aura-content/tenants/${TENANT}/refs/2026/12/cid-1`;
  assert.equal(assertRefsUri(refUri, TENANT), `tenants/${TENANT}/refs/2026/12/cid-1`);
  assert.throws(() => assertRefsUri(URI, TENANT), /content_ref_uri_tenant_mismatch/);
  const refSigned = presignPutRef(
    envOpts({
      content_uri: refUri,
      tenant_id: TENANT,
      content_type: 'text/plain',
    })
  );
  assert.ok(refSigned.upload_url.includes('/refs/'));
  assert.equal(refSigned.headers['content-type'], 'text/plain');
  assert.equal(refSigned.headers['if-none-match'], undefined);
  assert.equal(refSigned.upload_path, undefined, 'no browser path unless configured');
  assert.equal(signed.upload_path, undefined);

  // Browser path: same key under the UI-origin proxy prefix; signature/host unchanged.
  for (const prefix of ['/s3', 's3/', '/s3/']) {
    const b = presignPutRef(
      envOpts({ content_uri: refUri, tenant_id: TENANT, content_type: 'text/plain', browserPathPrefix: prefix })
    );
    assert.equal(b.upload_path, `/s3/aura-content/tenants/${TENANT}/refs/2026/12/cid-1`);
    assert.ok(b.upload_url.startsWith('http://rustfs.aura.svc.cluster.local:9000/aura-content/'));
  }
  const bb = presignPut(envOpts({ bundle_uri: URI, tenant_id: TENANT, env: { AURA_S3_BROWSER_PATH_PREFIX: '/s3' } }));
  assert.ok(bb.upload_path.startsWith(`/s3/aura-content/tenants/${TENANT}/bundles/`));

  // Chat attachments: refs/ under the caller's tenant only; bundles and other tenants never fetched.
  const attRef = `s3://aura-content/tenants/${TENANT}/refs/2026/12/abc`;
  const attBody = await getRefObject(
    attRef,
    envOpts({
      fetchImpl: async (url) => {
        assert.ok(String(url).endsWith(`/aura-content/tenants/${TENANT}/refs/2026/12/abc`));
        return { status: 200, body: Buffer.from('hello') };
      },
    }),
  );
  assert.strictEqual(attBody.toString(), 'hello');
  const never = envOpts({ fetchImpl: async () => { throw new Error('fetch_should_not_run'); } });
  for (const bad of [
    `s3://aura-content/tenants/other/refs/2026/12/abc`,
    `s3://aura-content/tenants/${TENANT}/bundles/mcp/demo/1/mod.js`,
    `s3://aura-content/x/tenants/${TENANT}/refs/2026/12/abc`,
    `s3://aura-content/tenants/${TENANT}/refs/../bundles/x`,
    `s3://aura-pg/tenants/${TENANT}/refs/2026/12/abc`,
  ]) {
    await assert.rejects(() => getRefObject(bad, never), /content_ref_uri_tenant_mismatch/, bad);
  }
  await assert.rejects(
    () => getRefObject(attRef, envOpts({ fetchImpl: async () => ({ status: 404, body: '' }) })),
    /content_ref_missing/,
  );

  const putBody = Buffer.from('cipher');
  const put = await putRefObject(
    envOpts({
      content_uri: attRef,
      tenant_id: TENANT,
      body: putBody,
      fetchImpl: async (url, init) => {
        assert.strictEqual(init.method, 'PUT');
        assert.ok(String(url).endsWith(`/aura-content/tenants/${TENANT}/refs/2026/12/abc`));
        assert.deepStrictEqual(init.body, putBody);
        return { status: 200 };
      },
    }),
  );
  assert.strictEqual(put.size_bytes, putBody.length);
  await assert.rejects(
    () =>
      putRefObject(
        envOpts({
          content_uri: `s3://aura-content/tenants/${TENANT}/bundles/mcp/demo/1/mod.js`,
          tenant_id: TENANT,
          body: putBody,
          fetchImpl: async () => {
            throw new Error('fetch_should_not_run');
          },
        }),
      ),
    /content_ref_uri_tenant_mismatch/,
  );

  console.log('get-object.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
