'use strict';

/**
 * LLM이 보내는 다양한 인자 모양({ id } · { value } · { text } · 문자열 숫자 · snake_case 별칭)을
 * 도구가 기대하는 평범한 값으로 접는다. agent-builder `normalizeGmailArgs` 이식.
 */

function pick(v, keys) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  for (const k of keys) {
    if (typeof v[k] === 'string' || typeof v[k] === 'number') return v[k];
  }
  return v;
}

function scalarString(v) {
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : v;
}

function toBool(v) {
  if (v && typeof v === 'object' && 'boolean' in v) v = v.boolean;
  if (typeof v === 'string') return ['true', '1', 'y', 'yes'].includes(v.trim().toLowerCase());
  if (typeof v === 'number') return v === 1;
  return v === true;
}

/** 문자열 → [문자열] · 배열 유지 · 객체 → 후보 키 하나. 쉼표 분해는 mime.parseAddressList가 한다. */
function toList(v, keys) {
  if (v == null || v === '') return undefined;
  if (Array.isArray(v)) return v.map((x) => pick(x, ['email', 'address', 'value']));
  if (typeof v === 'object') {
    const one = pick(v, keys);
    return typeof one === 'string' ? [one] : undefined;
  }
  return [String(v)];
}

const ALIASES = [
  ['max_results', 'maxResults'],
  ['email_id', 'emailId'],
  ['messageId', 'emailId'],
  ['message_id', 'emailId'],
  ['id', 'emailId'],
  ['thread_id', 'threadId'],
  ['in_reply_to_message_id', 'inReplyToMessageId'],
  ['inReplyTo', 'inReplyToMessageId'],
  ['include_spam_trash', 'includeSpamTrash'],
  ['is_html', 'isHtml'],
  ['time_zone', 'timeZone'],
];

/** @param {object} args raw tool arguments */
function normalizeGmailArgs(args) {
  const n = { ...(args && typeof args === 'object' && !Array.isArray(args) ? args : {}) };
  for (const [from, to] of ALIASES) {
    if (n[from] != null && n[to] == null) n[to] = n[from];
    delete n[from];
  }

  if (n.emailId != null) n.emailId = scalarString(pick(n.emailId, ['id', 'value', 'text', 'messageId', 'message_id']));

  if (n.maxResults != null) {
    let v = pick(n.maxResults, ['number', 'value', 'count', 'amount', 'size', 'total']);
    if (typeof v === 'string') v = parseInt(v, 10);
    if (typeof v === 'number' && Number.isFinite(v)) n.maxResults = Math.min(Math.max(Math.floor(v), 1), 100);
    else delete n.maxResults;
  }

  if (n.query != null) n.query = scalarString(pick(n.query, ['text', 'value', 'query', 'q', 'search']));
  if (n.subject != null) n.subject = scalarString(pick(n.subject, ['text', 'value', 'title', 'subject']));
  if (n.body != null) n.body = scalarString(pick(n.body, ['content', 'value', 'text', 'message', 'body']));
  if (n.threadId != null) n.threadId = scalarString(pick(n.threadId, ['id', 'value', 'threadId', 'thread_id']));
  if (n.inReplyToMessageId != null) {
    n.inReplyToMessageId = scalarString(pick(n.inReplyToMessageId, ['id', 'value', 'messageId', 'message_id']));
  }

  for (const [k, keys] of [
    ['to', ['email', 'value', 'address', 'to']],
    ['cc', ['emails', 'email', 'value', 'addresses', 'cc']],
    ['bcc', ['emails', 'email', 'value', 'addresses', 'bcc']],
  ]) {
    const list = toList(n[k], keys);
    if (list === undefined) delete n[k];
    else n[k] = list;
  }

  if (n.includeSpamTrash != null) n.includeSpamTrash = toBool(n.includeSpamTrash);
  if (n.isHtml != null) n.isHtml = toBool(n.isHtml);
  if (n.format && typeof n.format === 'object') n.format = n.format.type || n.format.value;
  if (n.timeZone && typeof n.timeZone === 'object') {
    n.timeZone = n.timeZone.timeZone || n.timeZone.zone || n.timeZone.timezone || n.timeZone.value;
  }
  return n;
}

module.exports = { normalizeGmailArgs };
