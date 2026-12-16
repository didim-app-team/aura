'use strict';

/**
 * Gmail message 리소스 → 모델용 압축 뷰.
 * - 헤더 이름은 대소문자 무시로 찾는다(원본은 "Subject"만 매칭).
 * - 본문은 중첩 multipart를 재귀로 훑어 text/plain 우선, 없으면 text/html → 텍스트.
 * - part의 charset(EUC-KR 등)으로 디코드한다(원본은 항상 UTF-8).
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function header(headers, name) {
  const want = name.toLowerCase();
  const h = (headers || []).find((x) => x && typeof x.name === 'string' && x.name.toLowerCase() === want);
  return h ? h.value : undefined;
}

function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code) => {
    const c = code.toLowerCase();
    if (c[0] === '#') {
      const n = c[1] === 'x' ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
      try {
        return String.fromCodePoint(n);
      } catch {
        return all;
      }
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, c) ? ENTITIES[c] : all;
  });
}

function htmlToText(html) {
  const text = String(html)
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decodeEntities(text)
    .replace(/ /g, ' ')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function charsetOf(part) {
  const ct = header(part.headers, 'Content-Type') || '';
  const m = ct.match(/charset\s*=\s*"?([^";\s]+)"?/i);
  return m ? m[1] : 'utf-8';
}

function decodeData(data, charset) {
  const bytes = Buffer.from(String(data), 'base64url');
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

function isAttachment(part) {
  return Boolean(part.filename) || /^attachment/i.test(header(part.headers, 'Content-Disposition') || '');
}

/** 깊이 우선으로 part를 돈다. */
function walk(part, visit) {
  if (!part || typeof part !== 'object') return;
  visit(part);
  if (Array.isArray(part.parts)) for (const p of part.parts) walk(p, visit);
}

function extractBody(payload) {
  let plain;
  let html;
  walk(payload, (p) => {
    if (isAttachment(p) || !p.body || !p.body.data) return;
    const mime = String(p.mimeType || '').toLowerCase();
    if (mime === 'text/plain' && plain === undefined) plain = decodeData(p.body.data, charsetOf(p));
    else if (mime === 'text/html' && html === undefined) html = decodeData(p.body.data, charsetOf(p));
  });
  if (plain !== undefined) return plain.replace(/\r\n/g, '\n').trim();
  if (html !== undefined) return htmlToText(html);
  return '';
}

function attachmentsOf(payload) {
  const out = [];
  walk(payload, (p) => {
    if (p.filename) out.push({ filename: p.filename, mime_type: p.mimeType, size: p.body ? p.body.size : undefined });
  });
  return out;
}

function localTime(ms, zone) {
  if (!Number.isFinite(ms)) return undefined;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const p = (t) => parts.find((x) => x.type === t).value;
  return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}:${p('second')}`;
}

function truncate(text, max) {
  const chars = Array.from(text);
  if (chars.length <= max) return { body: text, body_truncated: false, body_chars: chars.length };
  return { body: chars.slice(0, max).join(''), body_truncated: true, body_chars: chars.length };
}

function dropUndefined(o) {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/**
 * @param {object} msg Gmail users.messages resource
 * @param {{ zone: string, maxBodyChars?: number, withBody?: boolean, withDetails?: boolean }} opts
 */
function messageView(msg, opts) {
  const m = msg || {};
  const payload = m.payload || {};
  const h = payload.headers;
  const labels = Array.isArray(m.labelIds) ? m.labelIds : [];
  const view = {
    id: m.id,
    thread_id: m.threadId,
    subject: header(h, 'Subject'),
    from: header(h, 'From'),
    to: header(h, 'To'),
    cc: header(h, 'Cc'),
    date: header(h, 'Date'),
    received_local: localTime(Number(m.internalDate), opts.zone),
    snippet: m.snippet != null ? decodeEntities(m.snippet) : undefined,
    labels,
    unread: labels.includes('UNREAD'),
  };
  if (opts.withDetails) {
    view.message_id = header(h, 'Message-ID');
    view.attachments = attachmentsOf(payload);
  }
  if (opts.withBody) Object.assign(view, truncate(extractBody(payload), opts.maxBodyChars || 8000));
  return dropUndefined(view);
}

module.exports = { header, htmlToText, messageView };
