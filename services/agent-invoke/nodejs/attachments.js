'use strict';

/**
 * Chat attachments (`input.attachments[]` content_ref meta) → the user message the model reads.
 * Bytes come from the object store under the caller's tenant only (`getRefObject`); they never
 * travel on NATS. Text-like files and PDF text layers are inlined (capped), images become image
 * parts, anything else (read failures) is named in one line so the model knows it was attached
 * but unreadable. Contract: deploy/docs/chat-attachments.md "에이전트 읽기".
 */

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const TEXT_PER_FILE_CHARS = 12000;
const TEXT_TOTAL_CHARS = 24000;
const TEXT_TYPES = new Set(['text/plain', 'text/markdown', 'application/json']);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const PDF_EMPTY = '텍스트를 추출할 수 없음';
const PDF_ENCRYPTED = '암호가 걸려 본문을 읽을 수 없음';
const PDF_DAMAGED = 'PDF가 손상되어 본문을 읽을 수 없음';

let pdfjsPromise;
function loadPdfJs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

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

function safeName(a, i) {
  const n = a && typeof a.name === 'string' ? a.name.replace(/[\r\n\]]/g, ' ').trim() : '';
  return n.slice(0, 200) || `attachment-${i + 1}`;
}

/** @returns {Promise<{ text: string } | { error: string }>} */
async function extractPdfText(bytes) {
  try {
    const pdfjs = await loadPdfJs();
    const data = Uint8Array.from(Buffer.from(bytes));
    const doc = await pdfjs.getDocument({
      data,
      verbosity: 0,
      disableWorker: true,
      isEvalSupported: false,
      useSystemFonts: true,
    }).promise;
    const parts = [];
    for (let i = 1; i <= doc.numPages; i += 1) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      parts.push(content.items.map((it) => (it && it.str) || '').join(' '));
    }
    const text = parts.join('\n').replace(/\u0000/g, '').trim();
    if (!text) return { error: PDF_EMPTY };
    return { text };
  } catch (err) {
    const name = err && err.name;
    const msg = String((err && err.message) || '');
    if (name === 'PasswordException' || /password/i.test(msg)) return { error: PDF_ENCRYPTED };
    return { error: PDF_DAMAGED };
  }
}

function appendCappedText(blocks, name, meta, text, textBudget) {
  const cap = Math.min(TEXT_PER_FILE_CHARS, textBudget);
  if (cap <= 0) {
    blocks.push(`[첨부: ${name} (${meta}) — 첨부 본문 한도를 넘어 생략]`);
    return textBudget;
  }
  const cut = text.length > cap;
  const body = cut ? text.slice(0, cap) : text;
  blocks.push(`[첨부: ${name} (${meta})${cut ? ` — 앞 ${cap}자만` : ''}]\n<<<\n${body}\n>>>`);
  return textBudget - body.length;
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
    const readable = TEXT_TYPES.has(type) || IMAGE_TYPES.has(type) || type === 'application/pdf';
    if (!uri || !readable) {
      blocks.push(`[첨부: ${name} (${meta}) — 이 형식은 본문을 읽을 수 없음]`);
      continue;
    }
    let bytes;
    try {
      bytes = await deps.readRef(uri);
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
    let text;
    if (type === 'application/pdf') {
      const extracted = await extractPdfText(bytes);
      if (extracted.error) {
        blocks.push(`[첨부: ${name} (${meta}) — ${extracted.error}]`);
        continue;
      }
      text = extracted.text;
    } else {
      text = Buffer.from(bytes).toString('utf8');
    }
    textBudget = appendCappedText(blocks, name, meta, text, textBudget);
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
