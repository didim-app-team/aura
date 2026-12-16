'use strict';

const assert = require('assert');
const { factory } = require('./main');
const { normalizeTs, parseChannelIds } = require('./lib/slack-api');

const TOKEN = 'xoxb-lab-token-123';
const SECRETS = { slack_bot_token: TOKEN };
const CFG = { slack_team_id: 'T0LAB' };

const CHANNELS = {
  C01: { id: 'C01', name: 'general', is_private: false, is_archived: false, num_members: 12,
    topic: { value: '공지' }, purpose: { value: '전체 채널' }, created: 1, creator: 'U9', shared_team_ids: ['T0LAB'] },
  C02: { id: 'C02', name: 'dev', is_private: false, is_archived: false, num_members: 4,
    topic: { value: '' }, purpose: { value: '' } },
  C03: { id: 'C03', name: 'old', is_archived: true },
};

/** Fake Slack Web API: dispatch by method name. Records every call. */
function fakeSlack(overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = u.pathname.replace(/^\/api\//, '');
    const body = init.body != null ? String(init.body) : '';
    calls.push({ httpMethod: init.method || 'GET', url: u, method, headers: init.headers || {}, body });
    const reply = (status, json, headers = {}) => ({
      ok: status < 400,
      status,
      headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
      async json() { return json; },
    });
    if (overrides.status) return reply(overrides.status, { ok: false }, overrides.headers || {});
    if (overrides.slackError) return reply(200, { ok: false, error: overrides.slackError });
    switch (method) {
      case 'conversations.list':
        return reply(200, {
          ok: true,
          channels: [CHANNELS.C01, CHANNELS.C02],
          response_metadata: { next_cursor: 'dGVhbTpD' },
        });
      case 'conversations.info': {
        const ch = CHANNELS[u.searchParams.get('channel')];
        return reply(200, ch ? { ok: true, channel: ch } : { ok: false, error: 'channel_not_found' });
      }
      case 'chat.postMessage': {
        const b = JSON.parse(body);
        return reply(200, { ok: true, channel: b.channel, ts: '1700000000.000200',
          message: { type: 'message', text: b.text, user: 'UBOT', ts: '1700000000.000200', thread_ts: b.thread_ts,
            blocks: [{ type: 'rich_text' }], bot_profile: { id: 'B1' } } });
      }
      case 'reactions.add':
        return reply(200, { ok: true });
      case 'conversations.history':
        return reply(200, {
          ok: true,
          messages: [
            { type: 'message', user: 'U1', text: 'hi', ts: '1700000000.000100', reply_count: 2, thread_ts: '1700000000.000100',
              reactions: [{ name: 'thumbsup', count: 3, users: ['U2', 'U3', 'U4'] }], blocks: [{}], client_msg_id: 'x' },
          ],
          has_more: true,
          response_metadata: { next_cursor: 'bmV4dA==' },
        });
      case 'conversations.replies':
        return reply(200, {
          ok: true,
          messages: [
            { user: 'U1', text: 'parent', ts: '1700000000.000100', thread_ts: '1700000000.000100' },
            { user: 'U2', text: 'reply', ts: '1700000001.000100', thread_ts: '1700000000.000100' },
          ],
          has_more: false,
          response_metadata: { next_cursor: '' },
        });
      case 'users.list':
        return reply(200, {
          ok: true,
          members: [
            { id: 'U1', name: 'alice', real_name: 'Alice', deleted: false, is_bot: false, tz: 'Asia/Seoul',
              profile: { display_name: 'al', title: 'PM', email: 'a@example.com', image_512: 'x' } },
            { id: 'UBOT', name: 'bot', deleted: false, is_bot: true, profile: { display_name: '' } },
          ],
          response_metadata: { next_cursor: 'dXNlcg==' },
        });
      case 'users.profile.get':
        return reply(200, {
          ok: true,
          profile: { real_name: 'Alice', display_name: 'al', email: 'a@example.com', title: 'PM', phone: '010',
            status_text: '회의 중', status_emoji: ':calendar:', image_512: 'x',
            fields: { Xf1: { value: '플랫폼팀', alt: '', label: '부서' } } },
        });
      default:
        return reply(404, { ok: false, error: `unexpected ${method}` });
    }
  };
  return { fetchImpl, calls };
}

function last(calls) {
  return calls[calls.length - 1];
}

function assertAuth(call) {
  assert.strictEqual(call.headers.authorization, `Bearer ${TOKEN}`);
  assert.strictEqual(call.url.host, 'slack.com');
}

async function testHelpers() {
  assert.strictEqual(normalizeTs('1234567890123456'), '1234567890.123456');
  assert.strictEqual(normalizeTs('1234567890.123456'), '1234567890.123456');
  assert.strictEqual(normalizeTs(' 1234567890.123456 '), '1234567890.123456');
  assert.deepStrictEqual(parseChannelIds(' C01, C02 ,,'), ['C01', 'C02']);
  assert.deepStrictEqual(parseChannelIds(''), []);
  assert.deepStrictEqual(parseChannelIds(undefined), []);
}

async function testTools() {
  const s = fakeSlack();
  const mcp = factory({ ...CFG, fetchImpl: s.fetchImpl }, SECRETS);

  const listed = await mcp.listTools();
  assert.strictEqual(listed.ok, true);
  assert.deepStrictEqual(listed.tools.map((t) => t.name).sort(), [
    'slack_add_reaction',
    'slack_get_channel_history',
    'slack_get_thread_replies',
    'slack_get_user_profile',
    'slack_get_users',
    'slack_list_channels',
    'slack_post_message',
    'slack_reply_to_thread',
  ]);
  for (const t of listed.tools) assert.strictEqual(t.inputSchema.type, 'object');

  // list_channels (no allowlist) → conversations.list, GET query, limit clamped to 200.
  const ch = await mcp.runTool({ tool: 'slack_list_channels', arguments: { limit: 500, cursor: 'abc' } });
  assert.strictEqual(ch.ok, true, JSON.stringify(ch));
  assert.strictEqual(ch.tool, 'slack_list_channels');
  assert.strictEqual(ch.count, 2);
  assert.strictEqual(ch.next_cursor, 'dGVhbTpD');
  assert.deepStrictEqual(ch.channels[0], {
    id: 'C01', name: 'general', is_private: false, is_archived: false, num_members: 12, topic: '공지', purpose: '전체 채널',
  });
  let c = last(s.calls);
  assertAuth(c);
  assert.strictEqual(c.httpMethod, 'GET');
  assert.strictEqual(c.method, 'conversations.list');
  assert.strictEqual(c.url.searchParams.get('limit'), '200');
  assert.strictEqual(c.url.searchParams.get('cursor'), 'abc');
  assert.strictEqual(c.url.searchParams.get('team_id'), 'T0LAB');
  assert.strictEqual(c.url.searchParams.get('types'), 'public_channel');
  assert.strictEqual(c.url.searchParams.get('exclude_archived'), 'true');

  // post_message → chat.postMessage, JSON body.
  const posted = await mcp.runTool({ tool: 'slack_post_message', arguments: { channel_id: 'C01', text: '안녕' } });
  assert.strictEqual(posted.ok, true, JSON.stringify(posted));
  assert.deepStrictEqual(posted, {
    ok: true, tool: 'slack_post_message', channel: 'C01', ts: '1700000000.000200',
    message: { ts: '1700000000.000200', user: 'UBOT', text: '안녕' },
  });
  c = last(s.calls);
  assertAuth(c);
  assert.strictEqual(c.httpMethod, 'POST');
  assert.strictEqual(c.method, 'chat.postMessage');
  assert.match(c.headers['content-type'], /^application\/json/);
  assert.deepStrictEqual(JSON.parse(c.body), { channel: 'C01', text: '안녕' });

  // reply_to_thread — ts without period is normalized.
  const replied = await mcp.runTool({
    tool: 'slack_reply_to_thread',
    arguments: { channel_id: 'C01', thread_ts: '1700000000000100', text: '답글' },
  });
  assert.strictEqual(replied.ok, true, JSON.stringify(replied));
  assert.strictEqual(replied.tool, 'slack_reply_to_thread');
  assert.strictEqual(replied.message.thread_ts, '1700000000.000100');
  c = last(s.calls);
  assert.deepStrictEqual(JSON.parse(c.body), { channel: 'C01', thread_ts: '1700000000.000100', text: '답글' });

  // add_reaction — colons stripped, JSON body field `name`.
  const reacted = await mcp.runTool({
    tool: 'slack_add_reaction',
    arguments: { channel_id: 'C01', timestamp: '1700000000.000100', reaction: ':thumbsup:' },
  });
  assert.deepStrictEqual(reacted, {
    ok: true, tool: 'slack_add_reaction', channel: 'C01', timestamp: '1700000000.000100', reaction: 'thumbsup',
  });
  c = last(s.calls);
  assertAuth(c);
  assert.strictEqual(c.httpMethod, 'POST');
  assert.strictEqual(c.method, 'reactions.add');
  assert.match(c.headers['content-type'], /^application\/json/);
  assert.deepStrictEqual(JSON.parse(c.body), { channel: 'C01', timestamp: '1700000000.000100', name: 'thumbsup' });

  // channel history — default limit 10, compact messages, cursor kept.
  const hist = await mcp.runTool({ tool: 'slack_get_channel_history', arguments: { channel_id: 'C01' } });
  assert.strictEqual(hist.ok, true, JSON.stringify(hist));
  assert.strictEqual(hist.has_more, true);
  assert.strictEqual(hist.next_cursor, 'bmV4dA==');
  assert.deepStrictEqual(hist.messages[0], {
    ts: '1700000000.000100', user: 'U1', text: 'hi', thread_ts: '1700000000.000100', reply_count: 2,
    reactions: [{ name: 'thumbsup', count: 3 }],
  });
  c = last(s.calls);
  assertAuth(c);
  assert.strictEqual(c.httpMethod, 'GET');
  assert.strictEqual(c.method, 'conversations.history');
  assert.strictEqual(c.url.searchParams.get('channel'), 'C01');
  assert.strictEqual(c.url.searchParams.get('limit'), '10');

  // thread replies.
  const thr = await mcp.runTool({
    tool: 'slack_get_thread_replies',
    arguments: { channel_id: 'C01', thread_ts: '1700000000.000100' },
  });
  assert.strictEqual(thr.ok, true, JSON.stringify(thr));
  assert.strictEqual(thr.count, 2);
  assert.strictEqual(thr.messages[1].text, 'reply');
  assert.strictEqual(thr.next_cursor, '');
  c = last(s.calls);
  assert.strictEqual(c.method, 'conversations.replies');
  assert.strictEqual(c.url.searchParams.get('ts'), '1700000000.000100');

  // users.
  const users = await mcp.runTool({ tool: 'slack_get_users', arguments: { limit: 50, cursor: 'u1' } });
  assert.strictEqual(users.ok, true, JSON.stringify(users));
  assert.strictEqual(users.next_cursor, 'dXNlcg==');
  assert.deepStrictEqual(users.users[0], {
    id: 'U1', name: 'alice', real_name: 'Alice', display_name: 'al', title: 'PM', is_bot: false, deleted: false, tz: 'Asia/Seoul',
  });
  c = last(s.calls);
  assert.strictEqual(c.method, 'users.list');
  assert.strictEqual(c.url.searchParams.get('limit'), '50');
  assert.strictEqual(c.url.searchParams.get('cursor'), 'u1');
  assert.strictEqual(c.url.searchParams.get('team_id'), 'T0LAB');

  // user profile.
  const prof = await mcp.runTool({ tool: 'slack_get_user_profile', arguments: { user_id: 'U1' } });
  assert.strictEqual(prof.ok, true, JSON.stringify(prof));
  assert.strictEqual(prof.user_id, 'U1');
  assert.strictEqual(prof.profile.email, 'a@example.com');
  assert.strictEqual(prof.profile.status_text, '회의 중');
  assert.deepStrictEqual(prof.profile.fields, { 부서: '플랫폼팀' });
  assert.ok(!('image_512' in prof.profile));
  c = last(s.calls);
  assert.strictEqual(c.method, 'users.profile.get');
  assert.strictEqual(c.url.searchParams.get('user'), 'U1');
  assert.strictEqual(c.url.searchParams.get('include_labels'), 'true');

  // team_id is optional: omitted from the query when not configured.
  const noTeam = fakeSlack();
  await factory({ fetchImpl: noTeam.fetchImpl }, SECRETS).runTool({ tool: 'slack_get_users', arguments: {} });
  assert.strictEqual(last(noTeam.calls).url.searchParams.has('team_id'), false);
  assert.strictEqual(last(noTeam.calls).url.searchParams.get('limit'), '100');

  // ctx.input alias.
  const viaInput = await mcp.runTool({ tool: 'slack_get_user_profile', input: { user_id: 'U1' } });
  assert.strictEqual(viaInput.ok, true);
}

async function testAllowlist() {
  const s = fakeSlack();
  const mcp = factory({ ...CFG, slack_channel_ids: 'C01, C03,C99', fetchImpl: s.fetchImpl }, SECRETS);

  // list_channels → conversations.info per allowed id; archived / missing dropped.
  const ch = await mcp.runTool({ tool: 'slack_list_channels', arguments: {} });
  assert.strictEqual(ch.ok, true, JSON.stringify(ch));
  assert.deepStrictEqual(ch.channels.map((x) => x.id), ['C01']);
  assert.deepStrictEqual(ch.unavailable, [
    { id: 'C03', reason: 'archived' },
    { id: 'C99', reason: 'channel_not_found' },
  ]);
  assert.strictEqual(ch.next_cursor, '');
  assert.ok(s.calls.every((x) => x.method === 'conversations.info'));
  assert.ok(!s.calls.some((x) => x.method === 'conversations.list'));

  // every channel-taking tool refuses channels outside the list — no Slack call.
  const before = s.calls.length;
  const cases = [
    ['slack_post_message', { channel_id: 'C02', text: 'x' }],
    ['slack_reply_to_thread', { channel_id: 'C02', thread_ts: '1.2', text: 'x' }],
    ['slack_add_reaction', { channel_id: 'C02', timestamp: '1.2', reaction: 'x' }],
    ['slack_get_channel_history', { channel_id: 'C02' }],
    ['slack_get_thread_replies', { channel_id: 'C02', thread_ts: '1.2' }],
  ];
  for (const [tool, args] of cases) {
    const r = await mcp.runTool({ tool, arguments: args });
    assert.deepStrictEqual(r, { ok: false, error: 'channel_not_allowed', channel: 'C02' }, tool);
  }
  assert.strictEqual(s.calls.length, before);

  const okPost = await mcp.runTool({ tool: 'slack_post_message', arguments: { channel_id: 'C01', text: 'x' } });
  assert.strictEqual(okPost.ok, true);
}

async function testErrors() {
  // Slack returns HTTP 200 + ok:false.
  const bad = fakeSlack({ slackError: 'not_in_channel' });
  const r = await factory({ ...CFG, fetchImpl: bad.fetchImpl }, SECRETS).runTool({
    tool: 'slack_post_message',
    arguments: { channel_id: 'C01', text: 'x' },
  });
  assert.deepStrictEqual(r, { ok: false, error: 'slack_error', reason: 'not_in_channel' });

  // 429 with Retry-After.
  const limited = fakeSlack({ status: 429, headers: { 'retry-after': '30' } });
  const rl = await factory({ ...CFG, fetchImpl: limited.fetchImpl }, SECRETS).runTool({
    tool: 'slack_get_users',
    arguments: {},
  });
  assert.deepStrictEqual(rl, { ok: false, error: 'upstream_error', status: 429, retry_after: 30 });

  const down = fakeSlack({ status: 503 });
  const d = await factory({ ...CFG, fetchImpl: down.fetchImpl }, SECRETS).runTool({
    tool: 'slack_get_users',
    arguments: {},
  });
  assert.deepStrictEqual(d, { ok: false, error: 'upstream_error', status: 503 });

  const netFail = await factory({ fetchImpl: async () => { throw new Error(`boom ${TOKEN}`); } }, SECRETS).runTool({
    tool: 'slack_get_users',
    arguments: {},
  });
  assert.deepStrictEqual(netFail, { ok: false, error: 'upstream_error', status: 0, reason: 'network_error' });

  // auth error mapped as slack_error; token never echoed.
  const revoked = fakeSlack({ slackError: 'invalid_auth' });
  const ra = await factory({ fetchImpl: revoked.fetchImpl }, SECRETS).runTool({ tool: 'slack_get_users', arguments: {} });
  assert.strictEqual(ra.reason, 'invalid_auth');
  for (const x of [r, rl, d, netFail, ra]) assert.ok(!JSON.stringify(x).includes(TOKEN));

  const s = fakeSlack();
  const noSecrets = await factory({ fetchImpl: s.fetchImpl }, null).runTool({ tool: 'slack_get_users', arguments: {} });
  assert.deepStrictEqual(noSecrets, { ok: false, error: 'secrets_unresolved', missing: ['slack_bot_token'] });
  // a token placed in plain cfg is ignored (secret inputs only).
  const tokenInCfg = await factory({ slack_bot_token: TOKEN, fetchImpl: s.fetchImpl }, {}).runTool({
    tool: 'slack_get_users',
    arguments: {},
  });
  assert.strictEqual(tokenInCfg.error, 'secrets_unresolved');
  assert.strictEqual(s.calls.length, 0);

  const mcp = factory({ fetchImpl: s.fetchImpl }, SECRETS);
  const unknown = await mcp.runTool({ tool: 'nope', arguments: {} });
  assert.deepStrictEqual(unknown, { ok: false, error: 'unknown_tool', tool: 'nope' });

  const required = [
    ['slack_post_message', { text: 'x' }, 'channel_id_required'],
    ['slack_post_message', { channel_id: 'C01' }, 'text_required'],
    ['slack_reply_to_thread', { channel_id: 'C01', text: 'x' }, 'thread_ts_required'],
    ['slack_add_reaction', { channel_id: 'C01', reaction: 'x' }, 'timestamp_required'],
    ['slack_add_reaction', { channel_id: 'C01', timestamp: '1.2' }, 'reaction_required'],
    ['slack_get_channel_history', {}, 'channel_id_required'],
    ['slack_get_thread_replies', { channel_id: 'C01' }, 'thread_ts_required'],
    ['slack_get_user_profile', {}, 'user_id_required'],
  ];
  for (const [tool, args, code] of required) {
    const res = await mcp.runTool({ tool, arguments: args });
    assert.deepStrictEqual(res, { ok: false, error: code }, tool);
  }
  assert.strictEqual(s.calls.length, 0);
}

async function main() {
  await testHelpers();
  await testTools();
  await testAllowlist();
  await testErrors();
  console.log('mcp_connectors/slack selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
