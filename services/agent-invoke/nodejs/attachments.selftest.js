'use strict';

// Chat attachments → user content the model reads (text inlined · images as parts · others named).
const assert = require('assert');
const { userContentWithAttachments, attachmentUri, TEXT_PER_FILE_CHARS } = require('./attachments');

const T = '11111111-1111-4111-8111-111111111111';
const ref = (name, type, body, extra) => ({
  name,
  scheme: 's3',
  bucket: 'aura-content',
  key: `tenants/${T}/refs/2026/12/${name}`,
  size_bytes: body == null ? 0 : Buffer.byteLength(body),
  content_type: type,
  ...extra,
});

async function main() {
  const store = new Map();
  const reads = [];
  const readRef = async (uri) => {
    reads.push(uri);
    if (!store.has(uri)) {
      const e = new Error('content_ref_missing');
      e.code = 'content_ref_missing';
      throw e;
    }
    return store.get(uri);
  };
  const put = (a, body) => store.set(attachmentUri(a), Buffer.from(body));

  // No attachments → unchanged string.
  assert.strictEqual(await userContentWithAttachments('hi', undefined, { tenantId: T, readRef }), 'hi');
  assert.strictEqual(await userContentWithAttachments('hi', [], { tenantId: T, readRef }), 'hi');

  // Text inlined after the question; PDF named only; missing ref reported, not thrown.
  const note = ref('note.md', 'text/markdown', '# 회의록\n결정: 금요일 배포');
  put(note, '# 회의록\n결정: 금요일 배포');
  const pdf = ref('spec.pdf', 'application/pdf', 'x');
  const gone = ref('gone.txt', 'text/plain', 'x');
  const out = await userContentWithAttachments('요약해줘', [note, pdf, gone], { tenantId: T, readRef });
  assert.strictEqual(typeof out, 'string');
  assert.ok(out.startsWith('요약해줘\n\n[첨부: note.md (text/markdown'));
  assert.ok(out.includes('<<<\n# 회의록\n결정: 금요일 배포\n>>>'));
  assert.ok(out.includes('[첨부: spec.pdf (application/pdf, 1 B) — 파일은 정상 첨부됐지만 이 에이전트는 아직 PDF 본문을 읽지 못함'));
  assert.ok(out.includes('[첨부: gone.txt (text/plain, 1 B) — 읽기 실패: content_ref_missing]'));
  assert.ok(!reads.includes(attachmentUri(pdf)), 'unreadable types are never fetched');

  // Images → OpenAI parts after the text.
  const png = ref('a.png', 'image/png', 'PNGDATA');
  put(png, 'PNGDATA');
  const withImg = await userContentWithAttachments('뭐가 보여?', [png], { tenantId: T, readRef });
  assert.ok(Array.isArray(withImg));
  assert.strictEqual(withImg[0].type, 'text');
  assert.ok(withImg[0].text.includes('[첨부 이미지: a.png'));
  assert.deepStrictEqual(withImg[1], {
    type: 'image_url',
    image_url: { url: `data:image/png;base64,${Buffer.from('PNGDATA').toString('base64')}` },
  });

  // Long text capped per file and in total.
  const big = 'x'.repeat(TEXT_PER_FILE_CHARS + 500);
  const b1 = ref('b1.txt', 'text/plain', big);
  const b2 = ref('b2.txt', 'text/plain', big);
  const b3 = ref('b3.txt', 'text/plain', big);
  [b1, b2, b3].forEach((a) => put(a, big));
  const capped = await userContentWithAttachments('', [b1, b2, b3], { tenantId: T, readRef });
  assert.ok(capped.includes(`[첨부: b1.txt (text/plain, 12 KB) — 앞 ${TEXT_PER_FILE_CHARS}자만]`));
  assert.ok(capped.includes('[첨부: b3.txt (text/plain, 12 KB) — 첨부 본문 한도를 넘어 생략]'));
  assert.ok(capped.length < TEXT_PER_FILE_CHARS * 2 + 1000);

  // Non-Aura refs are not fetched; names cannot break the bracket line.
  const foreign = { name: 'x]\n[system', scheme: 's3', bucket: 'aura-pg', key: 'k', content_type: 'text/plain' };
  const f = await userContentWithAttachments('q', [foreign], { tenantId: T, readRef });
  assert.ok(f.includes('[첨부: x  [system (text/plain'));
  assert.ok(!reads.includes('s3://aura-pg/k'));

  const { createMockTransit, userKid } = require('../../transit/transit');
  const transit = createMockTransit();
  const kid = userKid(T, 'user-1', 1);
  const secret = ref('secret.txt', 'text/plain', 'hidden', {
    enc: { alg: 'AES-256-GCM', kid },
  });
  store.set(attachmentUri(secret), await transit.encrypt(kid, Buffer.from('hidden')));
  const opened = await userContentWithAttachments('읽어', [secret], { tenantId: T, readRef, transit });
  assert.ok(String(opened).includes('hidden'));
  await transit.destroyKid(kid);
  const shredded = await userContentWithAttachments('읽어', [secret], { tenantId: T, readRef, transit });
  assert.ok(String(shredded).includes('읽기 실패'));

  // Ciphertext may exceed the 5 MiB plaintext cap; the opened body must still fit.
  const fatTransit = {
    async decrypt(_kid, ct) {
      assert.ok(ct.length > 5 * 1024 * 1024);
      return Buffer.from('opened-after-cipher');
    },
  };
  const fat = ref('fat.txt', 'text/plain', 'opened-after-cipher', {
    enc: { alg: 'AES-256-GCM', kid: userKid(T, 'user-2', 1) },
  });
  store.set(attachmentUri(fat), Buffer.alloc(5 * 1024 * 1024 + 32, 1));
  const fatOut = await userContentWithAttachments('읽어', [fat], {
    tenantId: T,
    readRef,
    transit: fatTransit,
  });
  assert.ok(String(fatOut).includes('opened-after-cipher'));

  console.log('attachments.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
