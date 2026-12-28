'use strict';

/**
 * Chat attachments (`input.attachments[]` content_ref meta) → the user message the model reads.
 * Bytes come from the object store under the caller's tenant only (`getRefObject`); they never
 * travel on NATS. Text-like files are inlined (capped), images become image parts, anything else
 * (PDF, read failures) is named in one line so the model knows it was attached but unreadable.
 * Contract: deploy/docs/chat-attachments.md "에이전트 읽기".
 */

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** Transit ciphertext is larger than the 5 MiB plaintext cap. */
const MAX_CIPHERTEXT_BYTES = 8 * 1024 * 1024;
const TEXT_PER_FILE_CHARS = 12000;
const TEXT_TOTAL_CHARS = 24000;
const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'application/json']);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
/** PDF is accepted for upload but not extracted yet — say so, so the model does not call it broken. */
const PDF_NOTE =
  '파일은 정상 첨부됐지만 이 에이전트는 아직 PDF 본문을 읽지 못함. 필요한 부분을 텍스트로 붙여 달라고 안내할 것';

function sizeLabel(n) {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
}

/** Attachment meta → `s3://aura-content/<key>` or null when the shape is not an Aura ref. */
function attachmentUri(a) {
  if (!a || typeof a !== 'object') return null;
  if (a.scheme !== 's3' || a.bucket !== 'aura-content') return null;
  if (typeof a.key !== 'string' || !a.key) return null;
  return `s3://aura-content/${a.key}`;
}

function loadTransit() {
  try {
    return require('./transit');
  } catch (_) {
    return require('../../transit/transit');
  }
}

async function maybeDecrypt(bytes, attachment, deps) {
  const enc = attachment && attachment.enc;
  if (!enc || typeof enc !== 'object' || !enc.kid) return bytes;
  const transit = (deps && deps.transit) || loadTransit().transitFromEnv();
  if (!transit || typeof transit.decrypt !== 'function') {
    const err = new Error('transit_unconfigured');
    err.code = 'transit_unconfigured';
    throw err;
  }
  return transit.decrypt(enc.kid, bytes);
}

function safeName(a, i) {
  const n = a && typeof a.name === 'string' ? a.name.replace(/[\r\n\]]/g, ' ').trim() : '';
  return n.slice(0, 200) || `attachment-${i + 1}`;
}

/**
 * @param {string} userText
 * @param {unknown} attachments input.attachments
 * @param {{ tenantId: string, readRef: (uri: string) => Promise<Buffer> }} deps
 * @returns {Promise<string | Array<object>>} plain string when no image, else OpenAI content parts
 */
async function userContentWithAttachments(userText, attachments, deps) {
  const list = Array.isArray(attachments) ? attachments.slice(0, MAX_ATTACHMENTS) : [];
  if (!list.length) return userText;
  const blocks = [];
  const images = [];
  let textBudget = TEXT_TOTAL_CHARS;
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    const name = safeName(a, i);
    const type = a && typeof a.content_type === 'string' ? a.content_type : '';
    const uri = attachmentUri(a);
    const meta = `${type || 'unknown'}, ${sizeLabel(a && a.size_bytes)}`;
    const readable = TEXT_TYPES.has(type) || IMAGE_TYPES.has(type);
    if (uri && type === 'application/pdf') {
      blocks.push(`[첨부: ${name} (${meta}) — ${PDF_NOTE}]`);
      continue;
    }
    if (!uri || !readable) {
      blocks.push(`[첨부: ${name} (${meta}) — 이 형식은 본문을 읽을 수 없음]`);
      continue;
    }
    let bytes;
    try {
      bytes = await deps.readRef(uri);
      const encrypted = Boolean(a && a.enc && a.enc.kid);
      const rawLimit = encrypted ? MAX_CIPHERTEXT_BYTES : MAX_ATTACHMENT_BYTES;
      if (!bytes || bytes.length > rawLimit) {
        blocks.push(`[첨부: ${name} (${meta}) — 크기 초과로 읽지 않음]`);
        continue;
      }
      bytes = await maybeDecrypt(bytes, a, deps);
    } catch (err) {
      const code = (err && (err.code || err.message)) || 'read_failed';
      blocks.push(`[첨부: ${name} (${meta}) — 읽기 실패: ${String(code).slice(0, 80)}]`);
      continue;
    }
    if (!bytes || bytes.length > MAX_ATTACHMENT_BYTES) {
      blocks.push(`[첨부: ${name} (${meta}) — 크기 초과로 읽지 않음]`);
      continue;
    }
    if (IMAGE_TYPES.has(type)) {
      blocks.push(`[첨부 이미지: ${name} (${meta}) — 아래 이미지]`);
      images.push({
        type: 'image_url',
        image_url: { url: `data:${type};base64,${Buffer.from(bytes).toString('base64')}` },
      });
      continue;
    }
    let text = Buffer.from(bytes).toString('utf8');
    const cap = Math.min(TEXT_PER_FILE_CHARS, textBudget);
    if (cap <= 0) {
      blocks.push(`[첨부: ${name} (${meta}) — 첨부 본문 한도를 넘어 생략]`);
      continue;
    }
    const cut = text.length > cap;
    if (cut) text = text.slice(0, cap);
    textBudget -= text.length;
    blocks.push(
      `[첨부: ${name} (${meta})${cut ? ` — 앞 ${cap}자만` : ''}]\n<<<\n${text}\n>>>`,
    );
  }
  const text = [userText, ...blocks].filter(Boolean).join('\n\n');
  if (!images.length) return text;
  return [{ type: 'text', text }, ...images];
}

module.exports = {
  userContentWithAttachments,
  attachmentUri,
  MAX_ATTACHMENTS,
  TEXT_PER_FILE_CHARS,
  TEXT_TOTAL_CHARS,
};
