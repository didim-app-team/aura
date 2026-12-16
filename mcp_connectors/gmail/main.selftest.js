'use strict';

const assert = require('assert');
const { factory } = require('./main');
const { normalizeGmailArgs } = require('./lib/normalize');
const { encodeHeaderText, parseAddressList } = require('./lib/mime');
const { messageView, htmlToText } = require('./lib/message');

const SECRETS = { client_secret: 'sec-lab', refresh_token: '1//rt-lab' };
const CFG = { client_id: 'cid-lab.apps.googleusercontent.com', time_zone: 'Asia/Seoul', allow_send: true };

const b64url = (s) => Buffer.from(s, 'utf8').toString('base64url');

/** Gmail-shaped messages the fake serves. */
const MESSAGES = {
  m1: {
    id: 'm1',
    threadId: 't1',
    labelIds: ['INBOX', 'UNREAD'],
    snippet: '회의 자료 공유드립니다 &amp; 확인 부탁',
    internalDate: String(Date.parse('2026-12-17T01:00:00Z')),
    payload: {
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'Subject', value: '주간 회의 자료' },
        { name: 'From', value: 'Kim <kim@example.com>' },
        { name: 'To', value: 'me@example.com' },
        { name: 'CC', value: 'lee@example.com' },
        { name: 'Date', value: 'Thu, 17 Dec 2026 10:00:00 +0900' },
        { name: 'Message-ID', value: '<orig-1@mail.example.com>' },
        { name: 'References', value: '<root-0@mail.example.com>' },
      ],
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            {
              mimeType: 'text/plain',
              headers: [{ name: 'Content-Type', value: 'text/plain; charset="UTF-8"' }],
              body: { data: b64url('안녕하세요,\n자료 첨부합니다.') },
            },
            {
              mimeType: 'text/html',
              headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }],
              body: { data: b64url('<p>안녕하세요</p>') },
            },
          ],
        },
        {
          mimeType: 'application/pdf',
          filename: 'agenda.pdf',
          body: { attachmentId: 'att1', size: 1234 },
        },
      ],
    },
  },
  m2: {
    id: 'm2',
    threadId: 't2',
    labelIds: ['INBOX'],
    snippet: 'html only',
    internalDate: String(Date.parse('2026-12-16T01:00:00Z')),
    payload: {
      mimeType: 'text/html',
      headers: [
        { name: 'subject', value: 'HTML 공지' },
        { name: 'from', value: 'news@example.com' },
        { name: 'Content-Type', value: 'text/html; charset=utf-8' },
      ],
      body: {
        data: b64url(
          '<html><head><style>p{color:red}</style></head><body><p>첫 줄&nbsp;&amp;</p><br>둘째 줄 &#54620;&#xAE00;<script>x()</script></body></html>',
        ),
      },
    },
  },
  m3: {
    id: 'm3',
    threadId: 't3',
    labelIds: [],
    snippet: 'euc-kr',
    payload: {
      mimeType: 'text/plain',
      headers: [
        { name: 'Subject', value: 'legacy' },
        { name: 'Content-Type', value: 'text/plain; charset=EUC-KR' },
      ],
      // "안녕" in EUC-KR
      body: { data: Buffer.from([0xbe, 0xc8, 0xb3, 0xe7]).toString('base64url') },
    },
  },
  big: {
    id: 'big',
    threadId: 'tb',
    payload: {
      mimeType: 'text/plain',
      headers: [{ name: 'Subject', value: 'long' }],
      body: { data: b64url('가'.repeat(50)) },
    },
  },
};

/** Fake Google: token endpoint + Gmail v1. Records every call. */
function fakeGoogle(overrides = {}) {
  const calls = [];
  let tokenCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    const body = init.body != null ? String(init.body) : '';
    calls.push({ method, url: u, headers: init.headers || {}, body });
    const reply = (status, json) => ({ ok: status < 400, status, async json() { return json; } });
    if (u.host === 'oauth2.googleapis.com') {
      if (overrides.tokenStatus) return reply(overrides.tokenStatus, { error: 'invalid_grant' });
      tokenCount += 1;
      return reply(200, { access_token: `at-${tokenCount}`, expires_in: 3600, token_type: 'Bearer' });
    }
    assert.strictEqual(u.host, 'gmail.googleapis.com');
    if (overrides.apiStatus) return reply(overrides.apiStatus, { error: { message: 'nope' } });
    const p = u.pathname;
    if (p === '/gmail/v1/users/me/messages' && method === 'GET') {
      if (overrides.empty) return reply(200, { resultSizeEstimate: 0 });
      return reply(200, { messages: [{ id: 'm1', threadId: 't1' }, { id: 'm2', threadId: 't2' }] });
    }
    const m = p.match(/^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/);
    if (m && method === 'GET') {
      const msg = MESSAGES[decodeURIComponent(m[1])];
      if (!msg) return reply(404, { error: { message: 'Requested entity was not found.' } });
      return reply(200, msg);
    }
    if (p === '/gmail/v1/users/me/drafts' && method === 'POST') {
      const req = JSON.parse(body);
      return reply(200, { id: 'd1', message: { id: 'dm1', threadId: req.message.threadId || 'tn', labelIds: ['DRAFT'] } });
    }
    if (p === '/gmail/v1/users/me/messages/send' && method === 'POST') {
      const req = JSON.parse(body);
      return reply(200, { id: 's1', threadId: req.threadId || 'ts', labelIds: ['SENT'] });
    }
    if (p === '/gmail/v1/users/me/profile') {
      return reply(200, { emailAddress: 'me@example.com', messagesTotal: 42, threadsTotal: 30, historyId: '99' });
    }
    return reply(404, { error: { message: `unexpected ${method} ${p}` } });
  };
  return { fetchImpl, calls };
}

/** Decode a base64url RFC 2822 message into { headers (lower-case, unfolded), body }. */
function parseRaw(raw) {
  assert.match(raw, /^[A-Za-z0-9_-]+$/, 'raw must be base64url without padding');
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const idx = text.indexOf('\r\n\r\n');
  assert.ok(idx > 0, 'header/body separator');
  const head = text.slice(0, idx).replace(/\r\n[ \t]/g, ' ');
  for (const line of text.slice(0, idx).split('\r\n')) assert.ok(line.length <= 998, 'header line too long');
  const headers = {};
  for (const line of head.split('\r\n')) {
    const c = line.indexOf(':');
    headers[line.slice(0, c).toLowerCase()] = line.slice(c + 1).trim();
  }
  return { headers, body: text.slice(idx + 4), text };
}

/** RFC 2047 decoder (B encoding, adjacent words joined). */
function decodeWords(s) {
  return s
    .replace(/\?=\s+=\?/g, '?==?')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/gi, (_, b) => `\u0000${b}\u0000`)
    .split('\u0000')
    .reduce((acc, part, i) => {
      // odd indexes are base64 chunks; join consecutive chunks byte-wise
      if (i % 2 === 1) acc.bytes.push(Buffer.from(part, 'base64'));
      else {
        if (acc.bytes.length) acc.out += Buffer.concat(acc.bytes).toString('utf8');
        acc.bytes = [];
        acc.out += part;
      }
      return acc;
    }, { out: '', bytes: [] }).out;
}

function decodeBase64Body(body) {
  return Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
}

async function testHelpers() {
  // Normalizer: LLM-shaped wrappers → plain values.
  const n = normalizeGmailArgs({
    emailId: { id: 'm1' },
    max_results: '500',
    query: { text: 'is:unread' },
    includeSpamTrash: 'yes',
    to: { email: 'a@example.com' },
    subject: { value: '제목' },
    body: { content: '본문' },
    threadId: { id: 't1' },
    format: { type: 'metadata' },
  });
  assert.strictEqual(n.emailId, 'm1');
  assert.strictEqual(n.maxResults, 100);
  assert.strictEqual(n.query, 'is:unread');
  assert.strictEqual(n.includeSpamTrash, true);
  assert.deepStrictEqual(n.to, ['a@example.com']);
  assert.strictEqual(n.subject, '제목');
  assert.strictEqual(n.body, '본문');
  assert.strictEqual(n.threadId, 't1');
  assert.strictEqual(n.format, 'metadata');
  assert.ok(!('max_results' in n));
  // messageId is accepted as emailId (original normalized it but never read it).
  assert.strictEqual(normalizeGmailArgs({ messageId: 'm9' }).emailId, 'm9');

  // Address lists: comma string, arrays, display names (quoted commas kept together).
  const parsed = parseAddressList('a@example.com, "Lee, J" <lee@example.com>, 홍길동 <hong@example.com>');
  assert.strictEqual(parsed.ok, true, JSON.stringify(parsed));
  assert.deepStrictEqual(parsed.addresses.map((a) => a.email), ['a@example.com', 'lee@example.com', 'hong@example.com']);
  assert.strictEqual(parseAddressList(['x@example.com', 'bad']).ok, false);
  assert.strictEqual(parseAddressList('a@example.com\r\nBcc: evil@example.com').ok, false);

  // Long Korean subject folds into several encoded-words, each ≤ 75 chars.
  const long = '가나다라마바사아자차카타파하'.repeat(5);
  const enc = encodeHeaderText(long);
  for (const w of enc.split('\r\n ')) assert.ok(w.length <= 75, `encoded-word too long: ${w.length}`);
  assert.strictEqual(decodeWords(enc.replace(/\r\n /g, ' ')), long);
  assert.strictEqual(encodeHeaderText('plain ascii'), 'plain ascii');

  assert.strictEqual(htmlToText('<b>a</b>&lt;b&gt;<br/>c'), 'a<b>\nc');
  const v = messageView(MESSAGES.m1, { zone: 'Asia/Seoul', maxBodyChars: 100, withBody: true });
  assert.strictEqual(v.received_local, '2026-12-17 10:00:00');
}

async function testReadTools() {
  const g = fakeGoogle();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);

  const listed = await mcp.listTools();
  assert.strictEqual(listed.ok, true);
  assert.deepStrictEqual(listed.tools.map((t) => t.name).sort(), [
    'gmail_create_draft',
    'gmail_get_current_time',
    'gmail_get_email_details',
    'gmail_get_user_info',
    'gmail_list_emails',
    'gmail_search_emails',
    'gmail_send_email',
  ]);
  for (const t of listed.tools) assert.strictEqual(t.inputSchema.type, 'object');

  // list — ctx.arguments, then per-message metadata fetch.
  const ran = await mcp.runTool({
    tool: 'gmail_list_emails',
    arguments: { maxResults: 5, query: 'is:unread', includeSpamTrash: true },
  });
  assert.strictEqual(ran.ok, true, JSON.stringify(ran));
  assert.strictEqual(ran.tool, 'gmail_list_emails');
  assert.strictEqual(ran.count, 2);
  assert.deepStrictEqual(ran.emails[0], {
    id: 'm1',
    thread_id: 't1',
    subject: '주간 회의 자료',
    from: 'Kim <kim@example.com>',
    to: 'me@example.com',
    cc: 'lee@example.com',
    date: 'Thu, 17 Dec 2026 10:00:00 +0900',
    received_local: '2026-12-17 10:00:00',
    snippet: '회의 자료 공유드립니다 & 확인 부탁',
    labels: ['INBOX', 'UNREAD'],
    unread: true,
  });
  assert.strictEqual(ran.emails[1].subject, 'HTML 공지', 'header lookup is case-insensitive');
  assert.ok(!('body' in ran.emails[0]), 'list returns no bodies');

  const tokenCall = g.calls[0];
  assert.strictEqual(tokenCall.url.host, 'oauth2.googleapis.com');
  const form = new URLSearchParams(tokenCall.body);
  assert.strictEqual(form.get('grant_type'), 'refresh_token');
  assert.strictEqual(form.get('client_id'), 'cid-lab.apps.googleusercontent.com');
  assert.strictEqual(form.get('client_secret'), 'sec-lab');
  assert.strictEqual(form.get('refresh_token'), '1//rt-lab');
  const listCall = g.calls[1];
  assert.strictEqual(listCall.url.pathname, '/gmail/v1/users/me/messages');
  assert.strictEqual(listCall.headers.authorization, 'Bearer at-1');
  assert.strictEqual(listCall.url.searchParams.get('q'), 'is:unread');
  assert.strictEqual(listCall.url.searchParams.get('maxResults'), '5');
  assert.strictEqual(listCall.url.searchParams.get('includeSpamTrash'), 'true');
  const getCall = g.calls[2];
  assert.strictEqual(getCall.url.searchParams.get('format'), 'metadata');
  assert.deepStrictEqual(getCall.url.searchParams.getAll('metadataHeaders'), ['Subject', 'From', 'To', 'Cc', 'Date']);

  // Defaults: maxResults 10 · no q · includeSpamTrash false · clamp to 100.
  await mcp.runTool({ tool: 'gmail_list_emails', arguments: { maxResults: 1000 } });
  const list2 = g.calls.filter((c) => c.url.pathname === '/gmail/v1/users/me/messages').pop();
  assert.strictEqual(list2.url.searchParams.get('maxResults'), '100');
  assert.strictEqual(list2.url.searchParams.get('includeSpamTrash'), 'false');
  assert.strictEqual(list2.url.searchParams.has('q'), false);
  // Access token cached across calls on one instance.
  assert.strictEqual(g.calls.filter((c) => c.url.host === 'oauth2.googleapis.com').length, 1);

  const empty = await factory({ ...CFG, fetchImpl: fakeGoogle({ empty: true }).fetchImpl }, SECRETS).runTool({
    tool: 'gmail_list_emails',
    arguments: {},
  });
  assert.deepStrictEqual({ ok: empty.ok, count: empty.count, emails: empty.emails }, { ok: true, count: 0, emails: [] });

  // search — query required; same shape as list.
  const searched = await mcp.runTool({ tool: 'gmail_search_emails', arguments: { query: 'from:kim@example.com' } });
  assert.strictEqual(searched.ok, true);
  assert.strictEqual(searched.tool, 'gmail_search_emails');
  assert.strictEqual(searched.query, 'from:kim@example.com');
  assert.strictEqual(searched.count, 2);
  const noQuery = await mcp.runTool({ tool: 'gmail_search_emails', arguments: { query: '  ' } });
  assert.strictEqual(noQuery.error, 'query_required');

  // details — nested multipart: text/plain preferred, attachments listed.
  const d1 = await mcp.runTool({ tool: 'gmail_get_email_details', arguments: { emailId: 'm1' } });
  assert.strictEqual(d1.ok, true, JSON.stringify(d1));
  assert.strictEqual(d1.tool, 'gmail_get_email_details');
  assert.strictEqual(d1.email.body, '안녕하세요,\n자료 첨부합니다.');
  assert.strictEqual(d1.email.body_truncated, false);
  assert.strictEqual(d1.email.message_id, '<orig-1@mail.example.com>');
  assert.deepStrictEqual(d1.email.attachments, [{ filename: 'agenda.pdf', mime_type: 'application/pdf', size: 1234 }]);
  const detailCall = g.calls[g.calls.length - 1];
  assert.strictEqual(detailCall.url.pathname, '/gmail/v1/users/me/messages/m1');
  assert.strictEqual(detailCall.url.searchParams.get('format'), 'full');

  // html-only body → text (style/script dropped, entities decoded).
  const d2 = await mcp.runTool({ tool: 'gmail_get_email_details', arguments: { emailId: 'm2' } });
  assert.strictEqual(d2.email.body, '첫 줄 &\n\n둘째 줄 한글');

  // non-UTF-8 charset decoded.
  const d3 = await mcp.runTool({ tool: 'gmail_get_email_details', arguments: { email_id: 'm3' } });
  assert.strictEqual(d3.email.body, '안녕');

  // truncation by cfg.max_body_chars.
  const small = factory({ ...CFG, max_body_chars: 10, fetchImpl: g.fetchImpl }, SECRETS);
  const d4 = await small.runTool({ tool: 'gmail_get_email_details', arguments: { emailId: 'big' } });
  assert.strictEqual(d4.email.body, '가'.repeat(10));
  assert.strictEqual(d4.email.body_truncated, true);
  assert.strictEqual(d4.email.body_chars, 50);

  // metadata format: no body.
  const d5 = await mcp.runTool({ tool: 'gmail_get_email_details', arguments: { emailId: 'm1', format: 'metadata' } });
  assert.strictEqual(g.calls[g.calls.length - 1].url.searchParams.get('format'), 'metadata');
  assert.ok(!('body' in d5.email));

  const noId = await mcp.runTool({ tool: 'gmail_get_email_details', arguments: {} });
  assert.strictEqual(noId.error, 'email_id_required');
  const missing = await mcp.runTool({ tool: 'gmail_get_email_details', arguments: { emailId: 'zzz' } });
  assert.strictEqual(missing.error, 'upstream_error');
  assert.strictEqual(missing.status, 404);

  // user info — Gmail profile (gmail scopes only).
  const me = await mcp.runTool({ tool: 'gmail_get_user_info', arguments: {} });
  assert.deepStrictEqual(me, {
    ok: true,
    tool: 'gmail_get_user_info',
    email: 'me@example.com',
    messages_total: 42,
    threads_total: 30,
  });

  // current time needs no credentials; date is in the requested zone.
  const now = await factory({}, null).runTool({ tool: 'gmail_get_current_time', arguments: { timeZone: { timeZone: 'UTC' } } });
  assert.strictEqual(now.ok, true);
  assert.strictEqual(now.time_zone, 'UTC');
  assert.strictEqual(now.date, new Date().toISOString().slice(0, 10));
  const seoul = await factory({}, null).runTool({ tool: 'gmail_get_current_time', arguments: {} });
  assert.strictEqual(seoul.time_zone, 'Asia/Seoul');
}

async function testComposeTools() {
  const g = fakeGoogle();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);

  // draft — comma-separated to/cc/bcc (original string schema), Korean subject, Gmail-id reply threading.
  const draft = await mcp.runTool({
    tool: 'gmail_create_draft',
    arguments: {
      to: 'a@example.com, 홍길동 <hong@example.com>',
      cc: 'c@example.com',
      bcc: 'b@example.com',
      subject: 'Re: 주간 회의 자료 🙂',
      body: '확인했습니다.\n감사합니다.',
      inReplyToMessageId: 'm1',
    },
  });
  assert.strictEqual(draft.ok, true, JSON.stringify(draft));
  assert.strictEqual(draft.tool, 'gmail_create_draft');
  assert.strictEqual(draft.draft_id, 'd1');
  assert.strictEqual(draft.thread_id, 't1');
  assert.deepStrictEqual(draft.to, ['a@example.com', 'hong@example.com']);
  assert.strictEqual(draft.threaded, true);
  const replyLookup = g.calls.find((c) => c.url.pathname === '/gmail/v1/users/me/messages/m1');
  assert.strictEqual(replyLookup.url.searchParams.get('format'), 'metadata');
  const draftCall = g.calls[g.calls.length - 1];
  assert.strictEqual(draftCall.url.pathname, '/gmail/v1/users/me/drafts');
  assert.strictEqual(draftCall.method, 'POST');
  assert.strictEqual(draftCall.headers['content-type'], 'application/json');
  const dreq = JSON.parse(draftCall.body);
  assert.strictEqual(dreq.message.threadId, 't1', 'threadId taken from the replied-to message');
  const dmsg = parseRaw(dreq.message.raw);
  assert.strictEqual(dmsg.headers['mime-version'], '1.0');
  assert.match(dmsg.headers.to, /^a@example\.com, =\?UTF-8\?B\?[^?]+\?= <hong@example\.com>$/);
  assert.strictEqual(decodeWords(dmsg.headers.to), 'a@example.com, 홍길동 <hong@example.com>');
  assert.strictEqual(dmsg.headers.cc, 'c@example.com');
  assert.strictEqual(dmsg.headers.bcc, 'b@example.com');
  assert.strictEqual(decodeWords(dmsg.headers.subject), 'Re: 주간 회의 자료 🙂');
  assert.strictEqual(dmsg.headers['in-reply-to'], '<orig-1@mail.example.com>');
  assert.strictEqual(dmsg.headers.references, '<root-0@mail.example.com> <orig-1@mail.example.com>');
  assert.strictEqual(dmsg.headers['content-type'], 'text/plain; charset=UTF-8');
  assert.strictEqual(dmsg.headers['content-transfer-encoding'], 'base64');
  assert.strictEqual(decodeBase64Body(dmsg.body), '확인했습니다.\r\n감사합니다.');

  // draft with explicit RFC Message-ID + threadId → no lookup.
  const before = g.calls.length;
  const d2 = await mcp.runTool({
    tool: 'gmail_create_draft',
    arguments: { to: 'a@example.com', subject: 'x', body: 'y', threadId: 't9', inReplyToMessageId: '<abc@example.com>' },
  });
  assert.strictEqual(d2.ok, true, JSON.stringify(d2));
  assert.strictEqual(g.calls.length, before + 1);
  const d2req = JSON.parse(g.calls[g.calls.length - 1].body);
  assert.strictEqual(d2req.message.threadId, 't9');
  assert.strictEqual(parseRaw(d2req.message.raw).headers['in-reply-to'], '<abc@example.com>');

  // send — array recipients, HTML → multipart/alternative with a text part.
  const sent = await mcp.runTool({
    tool: 'gmail_send_email',
    arguments: {
      to: ['a@example.com', 'b@example.com'],
      cc: ['c@example.com'],
      subject: '공지',
      body: '<p>안녕 <b>모두</b></p>',
      isHtml: true,
    },
  });
  assert.strictEqual(sent.ok, true, JSON.stringify(sent));
  assert.strictEqual(sent.tool, 'gmail_send_email');
  assert.strictEqual(sent.message_id, 's1');
  assert.strictEqual(sent.content_type, 'html');
  const sendCall = g.calls[g.calls.length - 1];
  assert.strictEqual(sendCall.url.pathname, '/gmail/v1/users/me/messages/send');
  const sreq = JSON.parse(sendCall.body);
  assert.ok(!('threadId' in sreq));
  const smsg = parseRaw(sreq.raw);
  assert.strictEqual(smsg.headers.to, 'a@example.com, b@example.com');
  assert.strictEqual(decodeWords(smsg.headers.subject), '공지');
  const boundary = (smsg.headers['content-type'].match(/^multipart\/alternative; boundary="([^"]+)"$/) || [])[1];
  assert.ok(boundary, smsg.headers['content-type']);
  const parts = smsg.body.split(`--${boundary}`).slice(1, -1).map((p) => {
    const i = p.indexOf('\r\n\r\n');
    return { head: p.slice(0, i), body: decodeBase64Body(p.slice(i + 4).trim()) };
  });
  assert.strictEqual(parts.length, 2);
  assert.match(parts[0].head, /Content-Type: text\/plain; charset=UTF-8/);
  assert.strictEqual(parts[0].body, '안녕 모두');
  assert.match(parts[1].head, /Content-Type: text\/html; charset=UTF-8/);
  assert.strictEqual(parts[1].body, '<p>안녕 <b>모두</b></p>');
  assert.ok(smsg.body.trimEnd().endsWith(`--${boundary}--`));

  // Validation + header injection.
  const cases = [
    [{ subject: 's', body: 'b' }, 'to_required'],
    [{ to: 'a@example.com', body: 'b' }, 'subject_required'],
    [{ to: 'a@example.com', subject: 's' }, 'body_required'],
    [{ to: 'not-an-email', subject: 's', body: 'b' }, 'invalid_recipient'],
    [{ to: 'a@example.com\r\nBcc: evil@example.com', subject: 's', body: 'b' }, 'invalid_recipient'],
    [{ to: 'a@example.com', cc: 'bad', subject: 's', body: 'b' }, 'invalid_recipient'],
    [{ to: 'a@example.com', subject: 'hi\r\nBcc: evil@example.com', body: 'b' }, 'invalid_header'],
    [{ to: 'a@example.com', subject: 's', body: 'b', threadId: 't\r\nX: y' }, 'invalid_header'],
    [{ to: 'a@example.com', subject: 's', body: 'b', inReplyToMessageId: '<a@b>\r\nX: y' }, 'invalid_header'],
  ];
  const n0 = g.calls.length;
  for (const [args, code] of cases) {
    for (const tool of ['gmail_create_draft', 'gmail_send_email']) {
      const r = await mcp.runTool({ tool, arguments: args });
      assert.strictEqual(r.ok, false, `${tool} ${JSON.stringify(args)}`);
      assert.strictEqual(r.error, code, `${tool} ${JSON.stringify(args)} → ${JSON.stringify(r)}`);
    }
  }
  assert.strictEqual(g.calls.length, n0, 'invalid input never reaches Gmail');
  const bad = await mcp.runTool({ tool: 'gmail_send_email', arguments: { to: 'x', subject: 's', body: 'b' } });
  assert.strictEqual(bad.field, 'to');

  // Direct send is off unless the admin enables allow_send.
  const locked = await factory({ ...CFG, allow_send: undefined, fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_send_email',
    arguments: { to: 'a@example.com', subject: 's', body: 'b' },
  });
  assert.strictEqual(locked.error, 'send_disabled');
  const lockedStr = await factory({ ...CFG, allow_send: 'false', fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_send_email',
    arguments: { to: 'a@example.com', subject: 's', body: 'b' },
  });
  assert.strictEqual(lockedStr.error, 'send_disabled');
  const openStr = await factory({ ...CFG, allow_send: 'true', fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_send_email',
    arguments: { to: 'a@example.com', subject: 's', body: 'b' },
  });
  assert.strictEqual(openStr.ok, true);
  // Drafts stay available when send is locked.
  const draftLocked = await factory({ ...CFG, allow_send: false, fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_create_draft',
    arguments: { to: 'a@example.com', subject: 's', body: 'b' },
  });
  assert.strictEqual(draftLocked.ok, true);
}

async function testErrors() {
  const g = fakeGoogle();
  // ctx.input is accepted as an alias of ctx.arguments.
  const viaInput = await factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_search_emails',
    input: { query: 'is:starred' },
  });
  assert.strictEqual(viaInput.ok, true, JSON.stringify(viaInput));
  assert.strictEqual(g.calls[1].url.searchParams.get('q'), 'is:starred');

  const noSecrets = await factory({ ...CFG, fetchImpl: g.fetchImpl }, null).runTool({
    tool: 'gmail_list_emails',
    arguments: {},
  });
  assert.strictEqual(noSecrets.ok, false);
  assert.strictEqual(noSecrets.error, 'secrets_unresolved');
  assert.deepStrictEqual(noSecrets.missing, ['client_secret', 'refresh_token']);

  const noClientId = await factory({ fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_list_emails',
    arguments: {},
  });
  assert.deepStrictEqual(noClientId.missing, ['client_id']);

  const badGrant = fakeGoogle({ tokenStatus: 400 });
  const authFail = await factory({ ...CFG, fetchImpl: badGrant.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_list_emails',
    arguments: {},
  });
  assert.strictEqual(authFail.error, 'google_auth_failed');
  assert.strictEqual(authFail.reason, 'invalid_grant');
  const leak = JSON.stringify(authFail);
  assert.ok(!leak.includes('rt-lab') && !leak.includes('sec-lab'), 'tokens must not leak into errors');

  const apiDown = fakeGoogle({ apiStatus: 403 });
  const upstream = await factory({ ...CFG, fetchImpl: apiDown.fetchImpl }, SECRETS).runTool({
    tool: 'gmail_create_draft',
    arguments: { to: 'a@example.com', subject: 's', body: 'b' },
  });
  assert.strictEqual(upstream.error, 'upstream_error');
  assert.strictEqual(upstream.status, 403);
  assert.strictEqual(upstream.message, 'nope');

  const netDown = await factory(
    { ...CFG, fetchImpl: async (u) => {
      if (String(u).includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'at', expires_in: 3600 }) };
      throw new Error('ECONNRESET');
    } },
    SECRETS,
  ).runTool({ tool: 'gmail_get_user_info', arguments: {} });
  assert.strictEqual(netDown.error, 'upstream_error');
  assert.strictEqual(netDown.status, 0);

  const unknown = await factory(CFG, SECRETS).runTool({ tool: 'nope', arguments: {} });
  assert.strictEqual(unknown.error, 'unknown_tool');
}

async function main() {
  await testHelpers();
  await testReadTools();
  await testComposeTools();
  await testErrors();
  console.log('mcp_connectors/gmail selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
