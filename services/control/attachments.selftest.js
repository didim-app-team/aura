'use strict';

const assert = require('assert');
const {
  presignAttachment,
  uploadAttachment,
  MAX_ATTACHMENT_BYTES,
  ALLOWED_MIME,
} = require('./attachments');
const { createMockTransit, userKid } = require('../transit/transit');

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = 'user-1';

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

function fileBody(text = 'hello world!') {
  return {
    name: 'a.txt',
    content_type: 'text/plain',
    size_bytes: Buffer.byteLength(text),
    content_base64: Buffer.from(text).toString('base64'),
  };
}

async function main() {
  assert.ok(ALLOWED_MIME.has('application/pdf'));

  const gone = await presignAttachment();
  assert.strictEqual(gone.status, 410);
  assert.strictEqual(gone.body.error, 'plaintext_upload_forbidden');

  const transit = createMockTransit();
  const puts = [];
  const store = {
    async putRefObject(opts) {
      puts.push(opts);
      assert.ok(String(opts.content_uri).includes(`/tenants/${TENANT}/refs/`));
      assert.notStrictEqual(Buffer.from(opts.body).toString('utf8'), 'hello world!');
    },
  };

  const noName = await uploadAttachment(store, transit, fakePg(), TENANT, USER, {
    content_type: 'text/plain',
    size_bytes: 10,
    content_base64: Buffer.from('abcdefghij').toString('base64'),
  });
  assert.strictEqual(noName.status, 400);

  const badMime = await uploadAttachment(store, transit, fakePg(), TENANT, USER, {
    name: 'x.bin',
    content_type: 'application/octet-stream',
    size_bytes: 1,
    content_base64: Buffer.from('x').toString('base64'),
  });
  assert.strictEqual(badMime.body.error, 'mime_denied');

  const tooBig = await uploadAttachment(store, transit, fakePg(), TENANT, USER, {
    name: 'big.pdf',
    content_type: 'application/pdf',
    size_bytes: MAX_ATTACHMENT_BYTES + 1,
    content_base64: Buffer.alloc(1).toString('base64'),
  });
  assert.strictEqual(tooBig.body.error, 'too_large');

  const pg = fakePg();
  const body = fileBody();
  const ok = await uploadAttachment(store, transit, pg, TENANT, USER, body);
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.content_ref.scheme, 's3');
  assert.strictEqual(ok.body.content_ref.enc.alg, 'AES-256-GCM');
  assert.strictEqual(ok.body.content_ref.enc.kid, userKid(TENANT, USER, 1));
  assert.ok(ok.body.content_ref.size_bytes > body.size_bytes);
  assert.ok(!ok.body.upload_url);

  const ledger = pg.calls.find(([t]) => /INSERT INTO control_attachments/.test(t));
  assert.deepStrictEqual(ledger[1], [TENANT, ok.body.content_ref.key, USER]);

  const round = await transit.decrypt(ok.body.content_ref.enc.kid, puts[0].body);
  assert.strictEqual(round.toString('utf8'), 'hello world!');
  await transit.destroyKid(ok.body.content_ref.enc.kid);
  await assert.rejects(() => transit.decrypt(ok.body.content_ref.enc.kid, puts[0].body), /key_destroyed/);

  const live = createMockTransit();
  const anon = await uploadAttachment(store, live, fakePg(), TENANT, undefined, fileBody());
  assert.strictEqual(anon.body.error, 'principal_id_required');
  await assert.rejects(
    uploadAttachment(store, live, fakePg(true), TENANT, USER, fileBody()),
    /db_down/
  );

  const unconfigured = await uploadAttachment(
    {
      async putRefObject() {
        const err = new Error('object_store_unconfigured');
        throw err;
      },
    },
    live,
    fakePg(),
    TENANT,
    USER,
    fileBody()
  );
  assert.strictEqual(unconfigured.status, 501);

  const noTransit = await uploadAttachment(store, null, fakePg(), TENANT, USER, fileBody());
  assert.strictEqual(noTransit.status, 501);
  assert.strictEqual(noTransit.body.error, 'transit_unconfigured');

  console.log('attachments.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
