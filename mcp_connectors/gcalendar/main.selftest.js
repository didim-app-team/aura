'use strict';

const assert = require('assert');
const { factory } = require('./main');
const { normalizeCalendarArgs, offsetFor, toEventTime } = require('./lib/normalize');

const SECRETS = { client_secret: 'sec-lab', refresh_token: 'rt-lab' };
const CFG = { client_id: 'cid-lab', calendar_id: 'primary', time_zone: 'Asia/Seoul' };

/** Fake Google: token endpoint + Calendar v3. Records every call. */
function fakeGoogle(overrides = {}) {
  const calls = [];
  let tokenCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body != null ? String(init.body) : '';
    calls.push({ method: init.method || 'GET', url: u, headers: init.headers || {}, body });
    const reply = (status, json) => ({ ok: status < 400, status, async json() { return json; } });
    if (u.host === 'oauth2.googleapis.com') {
      if (overrides.tokenStatus) return reply(overrides.tokenStatus, { error: 'invalid_grant' });
      tokenCount += 1;
      return reply(200, { access_token: `at-${tokenCount}`, expires_in: 3600, token_type: 'Bearer' });
    }
    if (overrides.apiStatus) return reply(overrides.apiStatus, { error: { message: 'nope' } });
    const p = u.pathname;
    if (p === '/calendar/v3/calendars/primary/events' && (init.method || 'GET') === 'GET') {
      return reply(200, {
        items: [
          {
            id: 'ev1',
            summary: '주간 회의',
            start: { dateTime: '2026-12-17T10:00:00+09:00' },
            end: { dateTime: '2026-12-17T11:00:00+09:00' },
            location: '3층',
            status: 'confirmed',
            htmlLink: 'https://calendar.google.com/event?eid=1',
          },
          { id: 'ev2', summary: '휴가', start: { date: '2026-12-24' }, end: { date: '2026-12-25' } },
        ],
      });
    }
    if (p === '/calendar/v3/calendars/primary/events' && init.method === 'POST') {
      const ev = JSON.parse(body);
      return reply(200, { id: 'new1', htmlLink: 'https://calendar.google.com/x', ...ev });
    }
    if (p === '/calendar/v3/calendars/primary/events/ev1' && init.method === 'PATCH') {
      const ev = JSON.parse(body);
      return reply(200, { id: 'ev1', summary: '주간 회의', ...ev });
    }
    if (p === '/calendar/v3/calendars/primary') {
      return reply(200, { id: 'me@example.com', summary: 'me@example.com', timeZone: 'Asia/Seoul' });
    }
    return reply(404, { error: { message: `unexpected ${p}` } });
  };
  return { fetchImpl, calls };
}

async function testNormalize() {
  // Seoul has no DST; New York does — offsets come from Intl, not a hard-coded table.
  assert.strictEqual(offsetFor('Asia/Seoul', new Date('2026-07-01T00:00:00Z')), '+09:00');
  assert.strictEqual(offsetFor('America/New_York', new Date('2026-07-01T12:00:00Z')), '-04:00');
  assert.strictEqual(offsetFor('America/New_York', new Date('2026-01-15T12:00:00Z')), '-05:00');
  assert.strictEqual(offsetFor('UTC', new Date()), 'Z');

  const n = normalizeCalendarArgs(
    {
      summary: { value: '점심' },
      startDateTime: { date: '2026-12-17', time: '12:00' },
      endTime: 1797480000,
      fromDate: '2026-12-01',
      toDate: '2026-12-31',
      timeZone: { zone: 'Asia/Seoul' },
    },
    'Asia/Seoul',
  );
  assert.strictEqual(n.title, '점심');
  assert.strictEqual(n.startTime, '2026-12-17T12:00:00');
  assert.strictEqual(n.endTime, new Date(1797480000 * 1000).toISOString());
  assert.strictEqual(n.timeMin, '2026-12-01T00:00:00+09:00');
  assert.strictEqual(n.timeMax, '2026-12-31T23:59:59+09:00');
  assert.strictEqual(n.timeZone, 'Asia/Seoul');
  assert.ok(!('summary' in n) && !('startDateTime' in n) && !('fromDate' in n));

  // timeMin without offset picks up the zone's offset; "KST" abbreviation is translated.
  const m = normalizeCalendarArgs({ timeMin: '2026-12-17T09:00:00', timeMax: '2026-12-17T18:00 KST' }, 'Asia/Seoul');
  assert.strictEqual(m.timeMin, '2026-12-17T09:00:00+09:00');
  assert.strictEqual(m.timeMax, '2026-12-17T18:00+09:00');

  assert.deepStrictEqual(toEventTime('2026-12-24', 'Asia/Seoul'), { date: '2026-12-24' });
  assert.deepStrictEqual(toEventTime('2026-12-24T10:00:00', 'Asia/Seoul'), {
    dateTime: '2026-12-24T10:00:00',
    timeZone: 'Asia/Seoul',
  });
}

async function testTools() {
  const g = fakeGoogle();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);

  const listed = await mcp.listTools();
  assert.strictEqual(listed.ok, true);
  const names = listed.tools.map((t) => t.name).sort();
  assert.deepStrictEqual(names, [
    'calendar_create_event',
    'calendar_get_current_time',
    'calendar_get_user_info',
    'calendar_list_events',
    'calendar_update_event',
  ]);
  for (const t of listed.tools) assert.strictEqual(t.inputSchema.type, 'object');

  // list — args arrive as ctx.arguments (mcp-invoke wire).
  const ran = await mcp.runTool({
    tool: 'calendar_list_events',
    arguments: { timeMin: '2026-12-17', timeMax: '2026-12-31', maxResults: 5 },
  });
  assert.strictEqual(ran.ok, true, JSON.stringify(ran));
  assert.strictEqual(ran.tool, 'calendar_list_events');
  assert.strictEqual(ran.count, 2);
  assert.deepStrictEqual(ran.events[0], {
    id: 'ev1',
    summary: '주간 회의',
    description: undefined,
    start: '2026-12-17T10:00:00+09:00',
    end: '2026-12-17T11:00:00+09:00',
    all_day: false,
    location: '3층',
    status: 'confirmed',
    attendees: [],
    link: 'https://calendar.google.com/event?eid=1',
  });
  assert.strictEqual(ran.events[1].all_day, true);
  const tokenCall = g.calls[0];
  assert.strictEqual(tokenCall.url.host, 'oauth2.googleapis.com');
  const form = new URLSearchParams(tokenCall.body);
  assert.strictEqual(form.get('grant_type'), 'refresh_token');
  assert.strictEqual(form.get('client_id'), 'cid-lab');
  assert.strictEqual(form.get('client_secret'), 'sec-lab');
  assert.strictEqual(form.get('refresh_token'), 'rt-lab');
  const listCall = g.calls[1];
  assert.strictEqual(listCall.headers.authorization, 'Bearer at-1');
  assert.strictEqual(listCall.url.searchParams.get('timeMin'), '2026-12-17T00:00:00+09:00');
  assert.strictEqual(listCall.url.searchParams.get('timeMax'), '2026-12-31T23:59:59+09:00');
  assert.strictEqual(listCall.url.searchParams.get('maxResults'), '5');
  assert.strictEqual(listCall.url.searchParams.get('singleEvents'), 'true');
  assert.strictEqual(listCall.url.searchParams.get('orderBy'), 'startTime');

  // create — access token is cached across calls on the same instance.
  const created = await mcp.runTool({
    tool: 'calendar_create_event',
    arguments: {
      title: '디자인 리뷰',
      startTime: '2026-12-18T14:00:00',
      endTime: '2026-12-18T15:00:00',
      attendees: [{ email: 'a@example.com' }],
    },
  });
  assert.strictEqual(created.ok, true, JSON.stringify(created));
  assert.strictEqual(created.event.id, 'new1');
  const post = g.calls[g.calls.length - 1];
  assert.strictEqual(post.method, 'POST');
  assert.strictEqual(post.headers.authorization, 'Bearer at-1');
  const sent = JSON.parse(post.body);
  assert.deepStrictEqual(sent.start, { dateTime: '2026-12-18T14:00:00', timeZone: 'Asia/Seoul' });
  assert.deepStrictEqual(sent.attendees, [{ email: 'a@example.com' }]);
  assert.strictEqual(g.calls.filter((c) => c.url.host === 'oauth2.googleapis.com').length, 1);

  const createMissing = await mcp.runTool({ tool: 'calendar_create_event', arguments: { title: 'x' } });
  assert.strictEqual(createMissing.ok, false);
  assert.strictEqual(createMissing.error, 'start_end_required');

  // update — PATCH only the given fields; mixed date/dateTime is promoted to dateTime.
  const updated = await mcp.runTool({
    tool: 'calendar_update_event',
    arguments: { eventId: 'ev1', startTime: '2026-12-17', endTime: '2026-12-17T12:00:00' },
  });
  assert.strictEqual(updated.ok, true, JSON.stringify(updated));
  const patch = g.calls[g.calls.length - 1];
  assert.strictEqual(patch.method, 'PATCH');
  const patched = JSON.parse(patch.body);
  assert.deepStrictEqual(Object.keys(patched).sort(), ['end', 'start']);
  assert.deepStrictEqual(patched.start, { dateTime: '2026-12-17T00:00:00', timeZone: 'Asia/Seoul' });

  const updMissing = await mcp.runTool({ tool: 'calendar_update_event', arguments: { title: 'x' } });
  assert.strictEqual(updMissing.error, 'event_id_required');

  const me = await mcp.runTool({ tool: 'calendar_get_user_info', arguments: {} });
  assert.strictEqual(me.ok, true);
  assert.strictEqual(me.email, 'me@example.com');
  assert.strictEqual(me.time_zone, 'Asia/Seoul');

  // current time needs no credentials.
  const now = await factory({}, null).runTool({ tool: 'calendar_get_current_time', arguments: { timeZone: 'UTC' } });
  assert.strictEqual(now.ok, true);
  assert.strictEqual(now.time_zone, 'UTC');
  assert.match(now.iso, /Z$/);
}

async function testErrors() {
  const g = fakeGoogle();
  // ctx.input is accepted as an alias of ctx.arguments.
  const viaInput = await factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'calendar_list_events',
    input: { maxResults: 1 },
  });
  assert.strictEqual(viaInput.ok, true);

  const noSecrets = await factory({ ...CFG, fetchImpl: g.fetchImpl }, null).runTool({
    tool: 'calendar_list_events',
    arguments: {},
  });
  assert.strictEqual(noSecrets.ok, false);
  assert.strictEqual(noSecrets.error, 'secrets_unresolved');
  assert.deepStrictEqual(noSecrets.missing, ['client_secret', 'refresh_token']);

  const noClientId = await factory({ fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'calendar_list_events',
    arguments: {},
  });
  assert.strictEqual(noClientId.error, 'secrets_unresolved');
  assert.deepStrictEqual(noClientId.missing, ['client_id']);

  const badGrant = fakeGoogle({ tokenStatus: 400 });
  const authFail = await factory({ ...CFG, fetchImpl: badGrant.fetchImpl }, SECRETS).runTool({
    tool: 'calendar_list_events',
    arguments: {},
  });
  assert.strictEqual(authFail.ok, false);
  assert.strictEqual(authFail.error, 'google_auth_failed');
  assert.strictEqual(authFail.reason, 'invalid_grant');
  assert.ok(!JSON.stringify(authFail).includes('rt-lab'), 'refresh token must not leak into errors');

  const apiDown = fakeGoogle({ apiStatus: 403 });
  const upstream = await factory({ ...CFG, fetchImpl: apiDown.fetchImpl }, SECRETS).runTool({
    tool: 'calendar_list_events',
    arguments: {},
  });
  assert.strictEqual(upstream.error, 'upstream_error');
  assert.strictEqual(upstream.status, 403);

  const unknown = await factory(CFG, SECRETS).runTool({ tool: 'nope', arguments: {} });
  assert.strictEqual(unknown.error, 'unknown_tool');
}

async function main() {
  await testNormalize();
  await testTools();
  await testErrors();
  console.log('mcp_connectors/gcalendar selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
