'use strict';

const assert = require('assert');
const {
  presignAttachment,
  MAX_ATTACHMENT_BYTES,
  ALLOWED_MIME,
} = require('./attachments');

const TENANT = '11111111-1111-4111-8111-111111111111';

const USER = 'user-1';

/** Records SQL; `fail` makes the ledger insert throw. */
function fakePg(fail) {
  const calls = [];
  return {
    calls,
    async query(text, params) {
      calls.push([text, params]);
      if (fail && /INSERT INTO control_attachments/.test(text)) throw new Error('db_down');
      return { rows: [] };
    },
  };
}

async function main() {
  assert.ok(ALLOWED_MIME.has('application/pdf'));

  const noName = await presignAttachment(
    { presignPutRef() { return {}; } },
    fakePg(),
    TENANT,
    USER,
    { content_type: 'text/plain', size_bytes: 10 }
  );
  assert.strictEqual(noName.status, 400);

  const badMime = await presignAttachment(
    { presignPutRef() { return {}; } },
    fakePg(),
    TENANT,
    USER,
    { name: 'x.bin', content_type: 'application/octet-stream', size_bytes: 10 }
  );
  assert.strictEqual(badMime.body.error, 'mime_denied');

  const tooBig = await presignAttachment(
    { presignPutRef() { return {}; } },
    fakePg(),
    TENANT,
    USER,
    {
      name: 'big.pdf',
      content_type: 'application/pdf',
      size_bytes: MAX_ATTACHMENT_BYTES + 1,
    }
  );
  assert.strictEqual(tooBig.body.error, 'too_large');

  const pg = fakePg();
  const ok = await presignAttachment(
    {
      presignPutRef(opts) {
        assert.ok(String(opts.content_uri).includes(`/tenants/${TENANT}/refs/`));
        assert.strictEqual(opts.content_type, 'text/plain');
        return {
          upload_url: 'https://s3.example/put',
          headers: { Authorization: 'sig', 'content-type': 'text/plain' },
        };
      },
    },
    pg,
    TENANT,
    USER,
    { name: 'a.txt', content_type: 'text/plain', size_bytes: 12 }
  );
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.upload_url, 'https://s3.example/put');
  assert.strictEqual(ok.body.content_ref.scheme, 's3');
  assert.strictEqual(ok.body.content_ref.bucket, 'aura-content');
  assert.ok(ok.body.content_ref.key.includes(`tenants/${TENANT}/refs/`));
  assert.strictEqual(ok.body.content_ref.name, 'a.txt');
  assert.strictEqual(ok.body.content_ref.size_bytes, 12);

  const ledger = pg.calls.find(([t]) => /INSERT INTO control_attachments/.test(t));
  assert.deepStrictEqual(ledger[1], [TENANT, ok.body.content_ref.key, USER]);
  assert.ok(pg.calls.some(([t, p]) => /set_config/.test(t) && p[0] === TENANT));
  assert.strictEqual(pg.calls[pg.calls.length - 1][0], 'COMMIT');

  const file = { name: 'a.txt', content_type: 'text/plain', size_bytes: 12 };
  const signer = { presignPutRef: () => ({ upload_url: 'https://s3.example/put' }) };
  const anon = await presignAttachment(signer, fakePg(), TENANT, undefined, file);
  assert.strictEqual(anon.body.error, 'principal_id_required');
  // No owner record → no upload URL.
  await assert.rejects(presignAttachment(signer, fakePg(true), TENANT, USER, file), /db_down/);

  const unconfigured = await presignAttachment(
    {
      presignPutRef() {
        const err = new Error('object_store_unconfigured');
        throw err;
      },
    },
    fakePg(),
    TENANT,
    USER,
    { name: 'a.txt', content_type: 'text/plain', size_bytes: 1 }
  );
  assert.strictEqual(unconfigured.status, 501);

  console.log('attachments.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
