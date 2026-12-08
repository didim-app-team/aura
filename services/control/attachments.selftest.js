'use strict';

const assert = require('assert');
const {
  presignAttachment,
  MAX_ATTACHMENT_BYTES,
  ALLOWED_MIME,
} = require('./attachments');

const TENANT = '11111111-1111-4111-8111-111111111111';

async function main() {
  assert.ok(ALLOWED_MIME.has('application/pdf'));

  const noName = presignAttachment(
    { presignPutRef() { return {}; } },
    TENANT,
    { content_type: 'text/plain', size_bytes: 10 }
  );
  assert.strictEqual(noName.status, 400);

  const badMime = presignAttachment(
    { presignPutRef() { return {}; } },
    TENANT,
    { name: 'x.bin', content_type: 'application/octet-stream', size_bytes: 10 }
  );
  assert.strictEqual(badMime.body.error, 'mime_denied');

  const tooBig = presignAttachment(
    { presignPutRef() { return {}; } },
    TENANT,
    {
      name: 'big.pdf',
      content_type: 'application/pdf',
      size_bytes: MAX_ATTACHMENT_BYTES + 1,
    }
  );
  assert.strictEqual(tooBig.body.error, 'too_large');

  const ok = presignAttachment(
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
    TENANT,
    { name: 'a.txt', content_type: 'text/plain', size_bytes: 12 }
  );
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.upload_url, 'https://s3.example/put');
  assert.strictEqual(ok.body.content_ref.scheme, 's3');
  assert.strictEqual(ok.body.content_ref.bucket, 'aura-content');
  assert.ok(ok.body.content_ref.key.includes(`tenants/${TENANT}/refs/`));
  assert.strictEqual(ok.body.content_ref.name, 'a.txt');
  assert.strictEqual(ok.body.content_ref.size_bytes, 12);

  const unconfigured = presignAttachment(
    {
      presignPutRef() {
        const err = new Error('object_store_unconfigured');
        throw err;
      },
    },
    TENANT,
    { name: 'a.txt', content_type: 'text/plain', size_bytes: 1 }
  );
  assert.strictEqual(unconfigured.status, 501);

  console.log('attachments.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
