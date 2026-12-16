/**
 * Aura MCP bundle — Gmail (nodejs). Entrypoint: main:factory
 *
 * agent-builder gmail 서버 이식: 도구 이름·입력 필드는 그대로, 자격 증명은 Aura 번들 입력
 * (관리자 OAuth client + 사용자 개인 refresh token), Gmail v1은 fetch로 직접 호출(deps 없음).
 */
'use strict';

const { createTokenSource } = require('./lib/google-auth');
const { createGmailClient } = require('./lib/gmail-api');
const { buildRawMessage, hasLineBreak, parseAddressList } = require('./lib/mime');
const { header, htmlToText, messageView } = require('./lib/message');
const { normalizeGmailArgs } = require('./lib/normalize');

const DEFAULT_ZONE = 'Asia/Seoul';
const DEFAULT_MAX_BODY = 8000;
const LIST_HEADERS = ['Subject', 'From', 'To', 'Cc', 'Date'];
const FETCH_CONCURRENCY = 10;

const LIST_PROPS = {
  maxResults: { type: 'number', minimum: 1, maximum: 100, description: '최대 결과 수 (기본값: 10)' },
  includeSpamTrash: { type: 'boolean', description: '스팸/휴지통 포함 여부 (기본값: false)' },
};

const THREADING_PROPS = {
  threadId: { type: 'string', description: '선택사항: 기존 대화(스레드) ID' },
  inReplyToMessageId: {
    type: 'string',
    description: '선택사항: 답장할 메시지 ID (gmail_list_emails의 id 또는 <Message-ID>). 지정하면 같은 스레드로 묶인다',
  },
};

const TOOLS = [
  {
    name: 'gmail_list_emails',
    description: 'Gmail 이메일 목록을 조회합니다. 최대 결과 수 제한, 검색 쿼리, 스팸/휴지통 포함 여부를 지원합니다.',
    inputSchema: {
      type: 'object',
      properties: {
        maxResults: LIST_PROPS.maxResults,
        query: { type: 'string', description: "Gmail 검색 쿼리 (예: 'is:unread', 'from:user@example.com')" },
        includeSpamTrash: LIST_PROPS.includeSpamTrash,
      },
    },
  },
  {
    name: 'gmail_get_email_details',
    description: '특정 이메일의 상세 정보와 본문을 조회합니다. 이메일 ID는 gmail_list_emails / gmail_search_emails 결과의 id입니다.',
    inputSchema: {
      type: 'object',
      required: ['emailId'],
      properties: {
        emailId: { type: 'string', description: '조회할 이메일 ID' },
        format: { type: 'string', enum: ['full', 'minimal', 'metadata'], description: '상세 수준 (기본값: full — 본문 포함)' },
      },
    },
  },
  {
    name: 'gmail_search_emails',
    description: 'Gmail의 고급 검색 구문을 사용하여 이메일을 검색합니다. 발신자, 제목, 첨부파일 등으로 검색할 수 있습니다.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description: "Gmail 검색 쿼리 (예: 'from:user@example.com', 'subject:invoice', 'has:attachment')",
        },
        maxResults: LIST_PROPS.maxResults,
        includeSpamTrash: LIST_PROPS.includeSpamTrash,
      },
    },
  },
  {
    name: 'gmail_create_draft',
    description:
      '새로운 이메일 초안을 생성합니다. gmail_send_email보다 안전한 대안으로, 사용자가 Gmail에서 초안을 검토한 후 직접 전송합니다.',
    inputSchema: {
      type: 'object',
      required: ['to', 'subject', 'body'],
      properties: {
        to: { type: 'string', description: '수신자 이메일 주소 (여러 명이면 쉼표로 구분)' },
        subject: { type: 'string', description: '이메일 제목' },
        body: { type: 'string', description: '이메일 본문 (일반 텍스트, isHtml=true면 HTML)' },
        cc: { type: 'string', description: '참조 수신자 (쉼표로 구분)' },
        bcc: { type: 'string', description: '숨은참조 수신자 (쉼표로 구분)' },
        isHtml: { type: 'boolean', description: '본문이 HTML인지 여부 (기본값: false)' },
        ...THREADING_PROPS,
      },
    },
  },
  {
    name: 'gmail_get_user_info',
    description: '연결된 Gmail 계정 정보(이메일 주소, 메일·스레드 수)를 조회합니다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'gmail_get_current_time',
    description: '현재 날짜·시간·요일을 조회합니다. "오늘 온 메일" 같은 날짜 검색어(after:YYYY/MM/DD)를 만들기 전에 쓰세요.',
    inputSchema: {
      type: 'object',
      properties: {
        timeZone: { type: 'string', description: '시간대 (기본값: 번들 설정, 예: America/New_York, Europe/London)' },
      },
    },
  },
  {
    name: 'gmail_send_email',
    description:
      '이메일을 직접 전송합니다. 주의: 즉시 전송되며 되돌릴 수 없습니다. 초안 생성(gmail_create_draft)이 더 안전합니다. 관리자가 직접 전송을 허용한 경우에만 동작합니다.',
    inputSchema: {
      type: 'object',
      required: ['to', 'subject', 'body'],
      properties: {
        to: { type: 'array', items: { type: 'string', format: 'email' }, description: '수신자 이메일 주소 목록' },
        subject: { type: 'string', description: '이메일 제목' },
        body: { type: 'string', description: '이메일 본문 내용' },
        cc: { type: 'array', items: { type: 'string', format: 'email' }, description: '참조 수신자 이메일 주소 목록' },
        bcc: { type: 'array', items: { type: 'string', format: 'email' }, description: '숨은참조 수신자 이메일 주소 목록' },
        isHtml: { type: 'boolean', description: '본문이 HTML 형식인지 여부 (기본값: false)' },
        ...THREADING_PROPS,
      },
    },
  },
];

function str(v) {
  return v == null ? '' : String(v).trim();
}

function isValidZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function truthy(v) {
  return v === true || ['true', '1', 'yes', 'y'].includes(str(v).toLowerCase());
}

/** client_id is a plain admin value (cfg); client_secret · refresh_token are secrets. */
function resolveCreds(cfg, secrets) {
  const s = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
  const creds = {
    client_id: str(cfg.client_id) || str(s.client_id),
    client_secret: str(s.client_secret),
    refresh_token: str(s.refresh_token),
  };
  const missing = Object.keys(creds).filter((k) => !creds[k]);
  return missing.length ? { ok: false, missing } : { ok: true, creds };
}

function currentTime(timeZone) {
  const now = new Date();
  const fmt = (opts) => new Intl.DateTimeFormat('ko-KR', { timeZone, ...opts }).format(now);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(now);
  const p = (t) => parts.find((x) => x.type === t).value;
  return {
    ok: true,
    tool: 'gmail_get_current_time',
    time_zone: timeZone,
    date: `${p('year')}-${p('month')}-${p('day')}`,
    time: `${p('hour')}:${p('minute')}:${p('second')}`,
    day_of_week: fmt({ weekday: 'long' }),
    local: fmt({ dateStyle: 'full', timeStyle: 'medium' }),
    iso: now.toISOString(),
    timestamp: Math.floor(now.getTime() / 1000),
  };
}

/** Run fn over items with at most `limit` in flight; keeps order. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Validate compose args without touching Gmail.
 * @returns {{ ok: true, msg: object } | { ok: false, error: string }}
 */
function validateCompose(a) {
  if (!a.to || !a.to.length) return { ok: false, error: 'to_required' };
  if (!str(a.subject)) return { ok: false, error: 'subject_required' };
  if (a.body == null) return { ok: false, error: 'body_required' };
  const lists = {};
  for (const field of ['to', 'cc', 'bcc']) {
    const parsed = parseAddressList(a[field]);
    if (!parsed.ok) return { ok: false, error: 'invalid_recipient', field, value: parsed.value };
    lists[field] = parsed.addresses;
  }
  if (!lists.to.length) return { ok: false, error: 'to_required' };
  for (const field of ['subject', 'threadId', 'inReplyToMessageId']) {
    if (a[field] != null && hasLineBreak(a[field])) return { ok: false, error: 'invalid_header', field };
  }
  return { ok: true, lists };
}

/**
 * @param {object} cfg — client_id · time_zone · max_body_chars · allow_send (+ tests only: fetchImpl)
 * @param {object|null} secrets — { client_secret, refresh_token } selected by mcp-invoke
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const zone = str(c.time_zone) && isValidZone(str(c.time_zone)) ? str(c.time_zone) : DEFAULT_ZONE;
  const maxBody = Math.min(200000, Math.max(1, Math.trunc(Number(c.max_body_chars)) || DEFAULT_MAX_BODY));
  const allowSend = truthy(c.allow_send);
  const fetchImpl = c.fetchImpl || globalThis.fetch;
  const resolved = resolveCreds(c, secrets);
  const client = resolved.ok ? createGmailClient(createTokenSource(resolved.creds, fetchImpl), fetchImpl) : null;

  async function listWithDetails(tool, a, q) {
    const maxResults = a.maxResults || 10;
    const res = await client.listMessages({ q, maxResults, includeSpamTrash: a.includeSpamTrash === true });
    if (!res.ok) return res;
    const ids = (res.data.messages || []).slice(0, maxResults);
    const details = await mapLimit(ids, FETCH_CONCURRENCY, (m) =>
      client.getMessage(m.id, { format: 'metadata', metadataHeaders: LIST_HEADERS }),
    );
    const failed = details.find((d) => !d.ok);
    if (failed) return failed;
    const emails = details.map((d) => messageView(d.data, { zone }));
    return { ok: true, tool, count: emails.length, emails };
  }

  /** inReplyToMessageId: RFC <Message-ID> 그대로, Gmail id면 원본을 조회해 Message-ID·References·threadId를 얻는다. */
  async function threading(a) {
    const out = { threadId: str(a.threadId) || undefined, inReplyTo: undefined, references: undefined };
    const ref = str(a.inReplyToMessageId);
    if (!ref) return { ok: true, ...out };
    if (/^<[^<>\s]+>$/.test(ref)) return { ok: true, ...out, inReplyTo: ref, references: ref };
    const res = await client.getMessage(ref, { format: 'metadata', metadataHeaders: ['Message-ID', 'References'] });
    if (!res.ok) return res;
    const h = (res.data.payload || {}).headers;
    const msgId = str(header(h, 'Message-ID'));
    const refs = str(header(h, 'References'));
    return {
      ok: true,
      threadId: out.threadId || res.data.threadId,
      inReplyTo: msgId || undefined,
      references: msgId ? [refs, msgId].filter(Boolean).join(' ') : undefined,
    };
  }

  async function compose(tool, a, send) {
    const v = validateCompose(a);
    if (!v.ok) return v;
    if (send && !allowSend) {
      return { ok: false, error: 'send_disabled', hint: '관리자가 allow_send를 켜야 합니다. gmail_create_draft를 쓰세요.' };
    }
    const t = await threading(a);
    if (!t.ok) return t;
    const isHtml = a.isHtml === true;
    const body = String(a.body);
    const raw = buildRawMessage({
      to: v.lists.to,
      cc: v.lists.cc,
      bcc: v.lists.bcc,
      subject: str(a.subject),
      body,
      isHtml,
      plainText: isHtml ? htmlToText(body) : undefined,
      inReplyTo: t.inReplyTo,
      references: t.references,
    });
    const res = send ? await client.sendMessage(raw, t.threadId) : await client.createDraft(raw, t.threadId);
    if (!res.ok) return res;
    const emails = (list) => list.map((x) => x.email);
    const common = {
      to: emails(v.lists.to),
      cc: emails(v.lists.cc),
      bcc: emails(v.lists.bcc),
      subject: str(a.subject),
      content_type: isHtml ? 'html' : 'text',
      threaded: Boolean(t.inReplyTo),
    };
    if (send) {
      return { ok: true, tool, message_id: res.data.id, thread_id: res.data.threadId, ...common, sent: true };
    }
    const m = res.data.message || {};
    return {
      ok: true,
      tool,
      draft_id: res.data.id,
      message_id: m.id,
      thread_id: m.threadId,
      ...common,
      sent: false,
      note: '초안만 생성했습니다 — 전송되지 않았습니다. Gmail 초안함에서 검토 후 전송하세요.',
    };
  }

  const handlers = {
    gmail_list_emails(a) {
      return listWithDetails('gmail_list_emails', a, a.query != null ? str(a.query) : undefined);
    },

    async gmail_search_emails(a) {
      const q = str(a.query);
      if (!q) return { ok: false, error: 'query_required' };
      const res = await listWithDetails('gmail_search_emails', a, q);
      return res.ok ? { ...res, query: q } : res;
    },

    async gmail_get_email_details(a) {
      const id = str(a.emailId);
      if (!id) return { ok: false, error: 'email_id_required' };
      const format = ['minimal', 'metadata'].includes(a.format) ? a.format : 'full';
      const res = await client.getMessage(id, { format });
      if (!res.ok) return res;
      const email = messageView(res.data, {
        zone,
        withDetails: true,
        withBody: format === 'full',
        maxBodyChars: maxBody,
      });
      return { ok: true, tool: 'gmail_get_email_details', email };
    },

    gmail_create_draft(a) {
      return compose('gmail_create_draft', a, false);
    },

    gmail_send_email(a) {
      return compose('gmail_send_email', a, true);
    },

    async gmail_get_user_info() {
      const res = await client.getProfile();
      if (!res.ok) return res;
      return {
        ok: true,
        tool: 'gmail_get_user_info',
        email: res.data.emailAddress,
        messages_total: res.data.messagesTotal,
        threads_total: res.data.threadsTotal,
      };
    },
  };

  return {
    async listTools() {
      return { ok: true, tools: TOOLS };
    },
    async runTool(ctx) {
      const tool = ctx && ctx.tool;
      // mcp-invoke passes ctx.arguments; ctx.input kept for scaffold-style callers.
      const args = normalizeGmailArgs((ctx && (ctx.arguments || ctx.input)) || {});

      if (tool === 'gmail_get_current_time') {
        const tz = str(args.timeZone);
        return currentTime(tz && isValidZone(tz) ? tz : zone);
      }
      const handler = Object.prototype.hasOwnProperty.call(handlers, tool) ? handlers[tool] : null;
      if (!handler) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!resolved.ok) return { ok: false, error: 'secrets_unresolved', missing: resolved.missing };
      return handler(args);
    },
  };
}

module.exports = { factory, TOOLS };
