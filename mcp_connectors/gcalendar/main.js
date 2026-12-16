/**
 * Aura MCP bundle — Google Calendar (nodejs). Entrypoint: main:factory
 *
 * Ported from the agent-builder gcalendar server: same tool names, but credentials come
 * from Aura bundle inputs (admin OAuth client + per-user refresh token) instead of the
 * agent-builder PG, and Calendar v3 is called with fetch (no googleapis dependency).
 */
'use strict';

const { createTokenSource } = require('./lib/google-auth');
const { createCalendarClient, eventView } = require('./lib/calendar-api');
const { isValidZone, normalizeCalendarArgs, toEventTime } = require('./lib/normalize');

const DEFAULT_ZONE = 'Asia/Seoul';

const ATTENDEES = {
  type: 'array',
  description: '참석자 목록',
  items: {
    type: 'object',
    required: ['email'],
    properties: {
      email: { type: 'string', format: 'email' },
      displayName: { type: 'string' },
    },
  },
};

const DATETIME_HINT =
  'YYYY-MM-DD(종일) 또는 YYYY-MM-DDTHH:MM:SS. 오프셋이 없으면 timeZone(기본: 번들 설정) 기준';

const TOOLS = [
  {
    name: 'calendar_list_events',
    description:
      '캘린더 일정 목록을 조회합니다. 기간(timeMin~timeMax), 검색어, 최대 개수, 정렬을 지정할 수 있습니다. timeMin이 없으면 지금부터 조회합니다.',
    inputSchema: {
      type: 'object',
      properties: {
        timeMin: { type: 'string', description: `조회 시작. ${DATETIME_HINT}` },
        timeMax: { type: 'string', description: `조회 끝. ${DATETIME_HINT}` },
        query: { type: 'string', description: '제목·설명·장소·참석자 검색어' },
        maxResults: { type: 'integer', minimum: 1, maximum: 250, description: '최대 결과 수 (기본 10)' },
        orderBy: { type: 'string', enum: ['startTime', 'updated'], description: '정렬 (기본 startTime)' },
        timeZone: { type: 'string', description: 'IANA 시간대 (예: Asia/Seoul)' },
      },
    },
  },
  {
    name: 'calendar_create_event',
    description: '새 캘린더 일정을 만듭니다.',
    inputSchema: {
      type: 'object',
      required: ['title', 'startTime', 'endTime'],
      properties: {
        title: { type: 'string', description: '일정 제목' },
        description: { type: 'string' },
        location: { type: 'string' },
        startTime: { type: 'string', description: DATETIME_HINT },
        endTime: { type: 'string', description: DATETIME_HINT },
        timeZone: { type: 'string', description: 'IANA 시간대 (예: Asia/Seoul)' },
        attendees: ATTENDEES,
        recurrence: {
          type: 'array',
          items: { type: 'string' },
          description: 'RRULE 목록 (예: ["RRULE:FREQ=WEEKLY;COUNT=4"])',
        },
      },
    },
  },
  {
    name: 'calendar_update_event',
    description: '기존 일정을 수정합니다. 넘긴 필드만 바뀝니다.',
    inputSchema: {
      type: 'object',
      required: ['eventId'],
      properties: {
        eventId: { type: 'string', description: 'calendar_list_events 결과의 id' },
        title: { type: 'string' },
        description: { type: 'string' },
        location: { type: 'string' },
        startTime: { type: 'string', description: DATETIME_HINT },
        endTime: { type: 'string', description: DATETIME_HINT },
        timeZone: { type: 'string', description: 'IANA 시간대 (예: Asia/Seoul)' },
        attendees: ATTENDEES,
      },
    },
  },
  {
    name: 'calendar_get_user_info',
    description: '연결된 구글 캘린더 계정(이메일)과 캘린더 시간대를 조회합니다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'calendar_get_current_time',
    description: '현재 날짜·시간·요일을 조회합니다. 상대 날짜("내일", "다음 주")를 계산하기 전에 쓰세요.',
    inputSchema: {
      type: 'object',
      properties: { timeZone: { type: 'string', description: 'IANA 시간대 (기본: 번들 설정)' } },
    },
  },
];

function str(v) {
  return v == null ? '' : String(v).trim();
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
    tool: 'calendar_get_current_time',
    time_zone: timeZone,
    date: `${p('year')}-${p('month')}-${p('day')}`,
    time: `${p('hour')}:${p('minute')}:${p('second')}`,
    day_of_week: fmt({ weekday: 'long' }),
    local: fmt({ dateStyle: 'full', timeStyle: 'medium' }),
    iso: now.toISOString(),
    timestamp: Math.floor(now.getTime() / 1000),
  };
}

function attendeesBody(list) {
  if (!Array.isArray(list)) return undefined;
  return list
    .filter((a) => a && a.email)
    .map((a) => (a.displayName ? { email: String(a.email), displayName: String(a.displayName) } : { email: String(a.email) }));
}

/**
 * @param {object} cfg — client_id · calendar_id · time_zone (+ tests only: fetchImpl)
 * @param {object|null} secrets — { client_secret, refresh_token } selected by mcp-invoke
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const zone = isValidZone(str(c.time_zone)) && str(c.time_zone) ? str(c.time_zone) : DEFAULT_ZONE;
  const calendarId = str(c.calendar_id) || 'primary';
  const fetchImpl = c.fetchImpl || globalThis.fetch;
  const resolved = resolveCreds(c, secrets);
  const client = resolved.ok
    ? createCalendarClient(createTokenSource(resolved.creds, fetchImpl), fetchImpl, calendarId)
    : null;

  const handlers = {
    async calendar_list_events(a) {
      const res = await client.listEvents({
        timeMin: a.timeMin || new Date().toISOString(),
        timeMax: a.timeMax,
        q: a.query != null ? str(a.query) : undefined,
        maxResults: Math.min(250, Math.max(1, Math.trunc(Number(a.maxResults) || 10))),
        orderBy: a.orderBy === 'updated' ? 'updated' : 'startTime',
        singleEvents: true,
        timeZone: a.timeZone,
      });
      if (!res.ok) return res;
      const events = (res.data.items || []).map(eventView);
      return { ok: true, tool: 'calendar_list_events', calendar_id: calendarId, count: events.length, events };
    },

    async calendar_create_event(a) {
      if (!str(a.title)) return { ok: false, error: 'title_required' };
      if (!a.startTime || !a.endTime) return { ok: false, error: 'start_end_required' };
      const body = {
        summary: str(a.title),
        description: a.description,
        location: a.location,
        start: toEventTime(a.startTime, a.timeZone),
        end: toEventTime(a.endTime, a.timeZone),
        attendees: attendeesBody(a.attendees),
        recurrence: Array.isArray(a.recurrence) && a.recurrence.length ? a.recurrence.map(String) : undefined,
      };
      const res = await client.insertEvent(body);
      if (!res.ok) return res;
      return { ok: true, tool: 'calendar_create_event', event: eventView(res.data) };
    },

    async calendar_update_event(a) {
      const eventId = str(a.eventId || a.event_id || a.id);
      if (!eventId) return { ok: false, error: 'event_id_required' };
      const patch = {};
      if (a.title != null) patch.summary = str(a.title);
      if (a.description != null) patch.description = a.description;
      if (a.location != null) patch.location = a.location;
      if (a.startTime) patch.start = toEventTime(a.startTime, a.timeZone);
      if (a.endTime) patch.end = toEventTime(a.endTime, a.timeZone);
      const attendees = attendeesBody(a.attendees);
      if (attendees) patch.attendees = attendees;
      if (!Object.keys(patch).length) return { ok: false, error: 'nothing_to_update' };
      const res = await client.patchEvent(eventId, patch);
      if (!res.ok) return res;
      return { ok: true, tool: 'calendar_update_event', event: eventView(res.data) };
    },

    async calendar_get_user_info() {
      const res = await client.getCalendar();
      if (!res.ok) return res;
      return {
        ok: true,
        tool: 'calendar_get_user_info',
        calendar_id: calendarId,
        email: res.data.id,
        name: res.data.summary,
        time_zone: res.data.timeZone,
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
      const raw = (ctx && (ctx.arguments || ctx.input)) || {};
      const args = normalizeCalendarArgs(raw, zone);

      if (tool === 'calendar_get_current_time') return currentTime(args.timeZone);
      const handler = Object.prototype.hasOwnProperty.call(handlers, tool) ? handlers[tool] : null;
      if (!handler) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!resolved.ok) return { ok: false, error: 'secrets_unresolved', missing: resolved.missing };
      return handler(args);
    },
  };
}

module.exports = { factory, TOOLS };
