'use strict';

/**
 * RFC 2822 메시지 직접 조립 (nodemailer 없이).
 * - 비ASCII 헤더 텍스트는 RFC 2047 B encoded-word(≤75자)로 쪼개 접는다.
 * - 본문은 UTF-8 + base64(76자 줄) — 8bit 긴 줄 문제 회피.
 * - 주소·헤더 값에 CR/LF가 있으면 거부(헤더 주입 방지)는 호출자(parseAddressList · hasLineBreak)가 한다.
 */

const crypto = require('crypto');

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const EMAIL_RE = /^[^\s@<>",;()[\]\\]+@[^\s@<>",;()[\]\\]+\.[^\s@<>",;()[\]\\]+$/;
// 45 bytes → 60 base64 chars + "=?UTF-8?B?" + "?=" = 72 ≤ 75
const WORD_BYTES = 45;

function hasLineBreak(v) {
  return /[\r\n]/.test(String(v));
}

/** @returns {string} ASCII 그대로 · 아니면 접힌 encoded-word 열 */
function encodeHeaderText(text) {
  const s = String(text);
  if (PRINTABLE_ASCII.test(s)) return s;
  const words = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > WORD_BYTES) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

/** 따옴표·꺾쇠 밖의 쉼표/세미콜론으로만 나눈다 ("Lee, J" <…> 보존). */
function splitList(s) {
  const out = [];
  let cur = '';
  let quoted = false;
  let angle = false;
  for (const ch of s) {
    if (ch === '"' && !angle) quoted = !quoted;
    else if (ch === '<' && !quoted) angle = true;
    else if (ch === '>' && !quoted) angle = false;
    if ((ch === ',' || ch === ';') && !quoted && !angle) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

function parseOne(item) {
  const m = item.match(/^(.*?)\s*<([^<>]+)>$/);
  let name = '';
  let email = item;
  if (m) {
    name = m[1].trim().replace(/^"(.*)"$/, '$1').replace(/\\(["\\])/g, '$1');
    email = m[2].trim();
  }
  return EMAIL_RE.test(email) ? { name, email } : null;
}

/**
 * @param {string|string[]|undefined} v
 * @returns {{ ok: true, addresses: { name: string, email: string }[] } | { ok: false, value: string }}
 */
function parseAddressList(v) {
  const items = (Array.isArray(v) ? v : v == null ? [] : [v]).map((x) => (x == null ? '' : String(x)));
  const addresses = [];
  for (const raw of items) {
    if (hasLineBreak(raw)) return { ok: false, value: raw.replace(/[\r\n]+/g, ' ') };
    for (const item of splitList(raw)) {
      const a = parseOne(item);
      if (!a) return { ok: false, value: item };
      addresses.push(a);
    }
  }
  return { ok: true, addresses };
}

function formatAddress(a) {
  if (!a.name) return a.email;
  if (PRINTABLE_ASCII.test(a.name)) return `"${a.name.replace(/(["\\])/g, '\\$1')}" <${a.email}>`;
  return `${encodeHeaderText(a.name)} <${a.email}>`;
}

function base64Lines(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return b64.match(/.{1,76}/g)?.join('\r\n') || '';
}

function crlf(text) {
  return String(text).replace(/\r\n|\r|\n/g, '\r\n');
}

function textPart(subtype, text) {
  return [`Content-Type: text/${subtype}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', base64Lines(crlf(text))];
}

/**
 * @param {{ to: object[], cc?: object[], bcc?: object[], subject: string, body: string,
 *           isHtml?: boolean, plainText?: string, inReplyTo?: string, references?: string }} m
 * @returns {string} base64url (Gmail `raw`)
 */
function buildRawMessage(m) {
  const lines = ['MIME-Version: 1.0', `To: ${m.to.map(formatAddress).join(',\r\n ')}`];
  if (m.cc && m.cc.length) lines.push(`Cc: ${m.cc.map(formatAddress).join(',\r\n ')}`);
  if (m.bcc && m.bcc.length) lines.push(`Bcc: ${m.bcc.map(formatAddress).join(',\r\n ')}`);
  lines.push(`Subject: ${encodeHeaderText(m.subject)}`);
  if (m.inReplyTo) lines.push(`In-Reply-To: ${m.inReplyTo}`);
  if (m.references) lines.push(`References: ${m.references.split(/\s+/).filter(Boolean).join('\r\n ')}`);

  if (m.isHtml) {
    const boundary = `aura_${crypto.randomBytes(12).toString('hex')}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`, '');
    lines.push(`--${boundary}`, ...textPart('plain', m.plainText || ''));
    lines.push(`--${boundary}`, ...textPart('html', m.body));
    lines.push(`--${boundary}--`, '');
  } else {
    lines.push(...textPart('plain', m.body));
  }
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

module.exports = { buildRawMessage, encodeHeaderText, hasLineBreak, parseAddressList };
