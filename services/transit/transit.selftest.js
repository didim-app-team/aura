'use strict';

const assert = require('assert');
const {
  userKid,
  tenantKid,
  transitName,
  parseKid,
  createMockTransit,
  shredSubject,
  envTransit,
  ALG,
} = require('./transit');

const GOLDEN_ENCRYPT_URL =
  'http://openbao.example:8200/v1/transit/encrypt/tenant.ten.user.alice.v1';

async function main() {
  assert.strictEqual(ALG, 'AES-256-GCM');
  const kid = userKid('11111111-1111-4111-8111-111111111111', 'user-1', 1);
  assert.strictEqual(
    transitName(kid),
    'tenant.11111111-1111-4111-8111-111111111111.user.user-1.v1'
  );
  assert.deepStrictEqual(parseKid(kid).userId, 'user-1');
  parseKid(tenantKid('t1', 1));
  assert.throws(() => parseKid('tenant:t1:v0'), /kid_invalid/);

  const t = createMockTransit();
  const ct = await t.encrypt(kid, Buffer.from('hello pii'));
  assert.notStrictEqual(ct.toString('utf8'), 'hello pii');
  assert.strictEqual((await t.decrypt(kid, ct)).toString('utf8'), 'hello pii');
  await shredSubject(t, '11111111-1111-4111-8111-111111111111', 'user-1');
  await assert.rejects(() => t.decrypt(kid, ct), /key_destroyed/);

  const t2 = createMockTransit();
  const user = userKid('ten', 'alice', 1);
  const ten = tenantKid('ten', 1);
  const userCt = await t2.encrypt(user, Buffer.from('secret'));
  await t2.encrypt(ten, Buffer.from('other'));
  await assert.rejects(() => t2.decrypt(ten, userCt), /decrypt_failed|key_destroyed/);

  const seen = [];
  const http = envTransit(
    {
      AURA_OPENBAO_ADDR: 'http://openbao.example:8200/',
      AURA_OPENBAO_TOKEN: 'token',
      AURA_TRANSIT_MOUNT: 'transit',
    },
    async (url, opts) => {
      seen.push({ url, method: opts && opts.method });
      return {
        status: 200,
        json: async () => ({
          data: { ciphertext: 'vault:v1:x', plaintext: Buffer.from('ok').toString('base64'), keys: [] },
        }),
      };
    }
  );
  await http.encrypt(userKid('ten', 'alice', 1), Buffer.from('pii'));
  assert.ok(
    seen.some((c) => c.url === GOLDEN_ENCRYPT_URL),
    `Node Transit URL must be ${GOLDEN_ENCRYPT_URL}, got ${JSON.stringify(seen.map((c) => c.url))}`
  );

  console.log('transit.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
