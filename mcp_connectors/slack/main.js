/**
 * Aura MCP bundle — Slack (nodejs). Entrypoint: main:factory
 *
 * agent-builder slack 서버 이식: 도구 이름·입력 필드는 그대로, 자격 증명은 agent-builder PG
 * 대신 Aura 번들 입력 항목(봇 토큰=시크릿 · 팀/채널 범위=일반 값)에서 받는다. deps 없음(fetch).
 */
'use strict';

const {
  createSlackClient,
  normalizeTs,
  parseChannelIds,
  channelView,
  messageView,
  userView,
  profileView,
  nextCursor,
} = require('./lib/slack-api');

const TS_HINT =
  "메시지 타임스탬프 '1234567890.123456'. 점이 없는 16자리면 뒤 6자리 앞에 점을 넣어 해석합니다.";

const TOOLS = [
  {
    name: 'slack_list_channels',
    description:
      '워크스페이스의 공개 채널 목록을 조회합니다(페이지네이션). 관리자가 채널 범위를 지정했다면 그 채널만 보여 줍니다.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '최대 채널 수 (기본 100, 최대 200)', default: 100 },
        cursor: { type: 'string', description: '다음 페이지 커서 (이전 결과의 next_cursor)' },
      },
    },
  },
  {
    name: 'slack_post_message',
    description: '채널에 새 메시지를 보냅니다.',
    inputSchema: {
      type: 'object',
      required: ['channel_id', 'text'],
      properties: {
        channel_id: { type: 'string', description: '채널 ID (예: C0123456789)' },
        text: { type: 'string', description: '보낼 메시지' },
      },
    },
  },
  {
    name: 'slack_reply_to_thread',
    description: '특정 메시지 스레드에 답글을 보냅니다.',
    inputSchema: {
      type: 'object',
      required: ['channel_id', 'thread_ts', 'text'],
      properties: {
        channel_id: { type: 'string', description: '스레드가 있는 채널 ID' },
        thread_ts: { type: 'string', description: `부모 ${TS_HINT}` },
        text: { type: 'string', description: '답글 내용' },
      },
    },
  },
  {
    name: 'slack_add_reaction',
    description: '메시지에 이모지 리액션을 답니다.',
    inputSchema: {
      type: 'object',
      required: ['channel_id', 'timestamp', 'reaction'],
      properties: {
        channel_id: { type: 'string', description: '메시지가 있는 채널 ID' },
        timestamp: { type: 'string', description: TS_HINT },
        reaction: { type: 'string', description: '이모지 이름 (콜론 없이, 예: thumbsup)' },
      },
    },
  },
  {
    name: 'slack_get_channel_history',
    description: '채널의 최근 메시지를 조회합니다.',
    inputSchema: {
      type: 'object',
      required: ['channel_id'],
      properties: {
        channel_id: { type: 'string', description: '채널 ID' },
        limit: { type: 'number', description: '메시지 수 (기본 10, 최대 200)', default: 10 },
        cursor: { type: 'string', description: '더 오래된 메시지 페이지 커서 (이전 결과의 next_cursor)' },
      },
    },
  },
  {
    name: 'slack_get_thread_replies',
    description: '스레드의 답글을 조회합니다(부모 메시지 포함).',
    inputSchema: {
      type: 'object',
      required: ['channel_id', 'thread_ts'],
      properties: {
        channel_id: { type: 'string', description: '스레드가 있는 채널 ID' },
        thread_ts: { type: 'string', description: `부모 ${TS_HINT}` },
        limit: { type: 'number', description: '답글 수 (기본 100, 최대 200)', default: 100 },
        cursor: { type: 'string', description: '다음 페이지 커서 (이전 결과의 next_cursor)' },
      },
    },
  },
  {
    name: 'slack_get_users',
    description: '워크스페이스 사용자 목록과 기본 프로필을 조회합니다(페이지네이션).',
    inputSchema: {
      type: 'object',
      properties: {
        cursor: { type: 'string', description: '다음 페이지 커서 (이전 결과의 next_cursor)' },
        limit: { type: 'number', description: '최대 사용자 수 (기본 100, 최대 200)', default: 100 },
      },
    },
  },
  {
    name: 'slack_get_user_profile',
    description: '특정 사용자의 상세 프로필(이메일·직함·상태·사용자 지정 필드)을 조회합니다.',
    inputSchema: {
      type: 'object',
      required: ['user_id'],
      properties: { user_id: { type: 'string', description: '사용자 ID (예: U0123456789)' } },
    },
  },
];

const CHANNEL_TOOLS = new Set([
  'slack_post_message',
  'slack_reply_to_thread',
  'slack_add_reaction',
  'slack_get_channel_history',
  'slack_get_thread_replies',
]);

function str(v) {
  return v == null ? '' : String(v).trim();
}

function clampInt(v, def, max) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(max, n);
}

/** 봇 토큰은 시크릿 입력으로만 받는다 (cfg에 평문으로 와도 쓰지 않음). */
function resolveToken(secrets) {
  const s = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
  const token = str(s.slack_bot_token);
  return token ? { ok: true, token } : { ok: false, missing: ['slack_bot_token'] };
}

/**
 * @param {object} cfg — slack_team_id · slack_channel_ids (+ tests only: fetchImpl)
 * @param {object|null} secrets — { slack_bot_token } selected by mcp-invoke
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const teamId = str(c.slack_team_id) || undefined;
  const allowed = parseChannelIds(c.slack_channel_ids);
  const allowSet = allowed.length ? new Set(allowed) : null;
  const fetchImpl = c.fetchImpl || globalThis.fetch;
  const resolved = resolveToken(secrets);
  const client = resolved.ok ? createSlackClient(resolved.token, fetchImpl) : null;

  const handlers = {
    async slack_list_channels(a) {
      const limit = clampInt(a.limit, 100, 200);
      if (allowSet) {
        // 채널 범위가 지정되면 그 채널만 conversations.info로 조회 (페이지 없음).
        const channels = [];
        const unavailable = [];
        for (const id of allowed.slice(0, limit)) {
          const res = await client.conversationInfo(id);
          if (!res.ok && res.error !== 'slack_error') return res;
          if (!res.ok) unavailable.push({ id, reason: res.reason });
          else if (res.data.channel && res.data.channel.is_archived) unavailable.push({ id, reason: 'archived' });
          else channels.push(channelView(res.data.channel));
        }
        const out = { ok: true, tool: 'slack_list_channels', count: channels.length, channels, next_cursor: '' };
        if (unavailable.length) out.unavailable = unavailable;
        return out;
      }
      const res = await client.listConversations({
        types: 'public_channel',
        exclude_archived: 'true',
        limit,
        cursor: str(a.cursor) || undefined,
        team_id: teamId,
      });
      if (!res.ok) return res;
      const channels = (res.data.channels || []).map(channelView);
      return { ok: true, tool: 'slack_list_channels', count: channels.length, channels, next_cursor: nextCursor(res.data) };
    },

    async slack_post_message(a, channel) {
      const text = a.text == null ? '' : String(a.text);
      if (!text.trim()) return { ok: false, error: 'text_required' };
      const res = await client.postMessage({ channel, text });
      if (!res.ok) return res;
      return { ok: true, tool: 'slack_post_message', channel: res.data.channel, ts: res.data.ts, message: messageView(res.data.message) };
    },

    async slack_reply_to_thread(a, channel) {
      const threadTs = normalizeTs(a.thread_ts);
      if (!threadTs) return { ok: false, error: 'thread_ts_required' };
      const text = a.text == null ? '' : String(a.text);
      if (!text.trim()) return { ok: false, error: 'text_required' };
      const res = await client.postMessage({ channel, thread_ts: threadTs, text });
      if (!res.ok) return res;
      return { ok: true, tool: 'slack_reply_to_thread', channel: res.data.channel, ts: res.data.ts, message: messageView(res.data.message) };
    },

    async slack_add_reaction(a, channel) {
      const timestamp = normalizeTs(a.timestamp);
      if (!timestamp) return { ok: false, error: 'timestamp_required' };
      const name = str(a.reaction).replace(/^:+|:+$/g, '');
      if (!name) return { ok: false, error: 'reaction_required' };
      const res = await client.addReaction({ channel, timestamp, name });
      if (!res.ok) return res;
      return { ok: true, tool: 'slack_add_reaction', channel, timestamp, reaction: name };
    },

    async slack_get_channel_history(a, channel) {
      const res = await client.history({ channel, limit: clampInt(a.limit, 10, 200), cursor: str(a.cursor) || undefined });
      if (!res.ok) return res;
      const messages = (res.data.messages || []).map(messageView);
      return {
        ok: true,
        tool: 'slack_get_channel_history',
        channel,
        count: messages.length,
        messages,
        has_more: Boolean(res.data.has_more),
        next_cursor: nextCursor(res.data),
      };
    },

    async slack_get_thread_replies(a, channel) {
      const ts = normalizeTs(a.thread_ts);
      if (!ts) return { ok: false, error: 'thread_ts_required' };
      const res = await client.replies({ channel, ts, limit: clampInt(a.limit, 100, 200), cursor: str(a.cursor) || undefined });
      if (!res.ok) return res;
      const messages = (res.data.messages || []).map(messageView);
      return {
        ok: true,
        tool: 'slack_get_thread_replies',
        channel,
        thread_ts: ts,
        count: messages.length,
        messages,
        has_more: Boolean(res.data.has_more),
        next_cursor: nextCursor(res.data),
      };
    },

    async slack_get_users(a) {
      const res = await client.listUsers({ limit: clampInt(a.limit, 100, 200), cursor: str(a.cursor) || undefined, team_id: teamId });
      if (!res.ok) return res;
      const users = (res.data.members || []).map(userView);
      return { ok: true, tool: 'slack_get_users', count: users.length, users, next_cursor: nextCursor(res.data) };
    },

    async slack_get_user_profile(a) {
      const userId = str(a.user_id);
      if (!userId) return { ok: false, error: 'user_id_required' };
      const res = await client.userProfile(userId);
      if (!res.ok) return res;
      return { ok: true, tool: 'slack_get_user_profile', user_id: userId, profile: profileView(res.data.profile) };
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
      const args = raw && typeof raw === 'object' ? raw : {};

      const handler = Object.prototype.hasOwnProperty.call(handlers, tool) ? handlers[tool] : null;
      if (!handler) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!resolved.ok) return { ok: false, error: 'secrets_unresolved', missing: resolved.missing };

      if (!CHANNEL_TOOLS.has(tool)) return handler(args);
      const channel = str(args.channel_id);
      if (!channel) return { ok: false, error: 'channel_id_required' };
      if (allowSet && !allowSet.has(channel)) return { ok: false, error: 'channel_not_allowed', channel };
      return handler(args, channel);
    },
  };
}

module.exports = { factory, TOOLS };
