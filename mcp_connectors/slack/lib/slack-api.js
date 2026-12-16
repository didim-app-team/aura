'use strict';

/**
 * Slack Web API 얇은 클라이언트 — 호출 하나당 요청 하나.
 * - 읽기 메서드: GET + query string
 * - 쓰기 메서드(chat.postMessage · reactions.add): POST + JSON body
 * Slack은 실패도 HTTP 200 + { ok:false, error }로 준다 → slack_error.
 * 토큰은 이 클로저 안에만 있고 결과·오류에 넣지 않는다.
 */

const API = 'https://slack.com/api';

/**
 * @param {string} token xoxb-/xoxp- 토큰
 * @param {typeof fetch} fetchImpl
 */
function createSlackClient(token, fetchImpl) {
  async function call(method, { query, body } = {}) {
    const url = new URL(`${API}/${method}`);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json; charset=utf-8';
    let res;
    try {
      res = await fetchImpl(url, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: 'upstream_error', status: 0, reason: 'network_error' };
    }
    if (!res.ok) {
      const out = { ok: false, error: 'upstream_error', status: res.status };
      const ra = retryAfter(res);
      if (ra != null) out.retry_after = ra;
      return out;
    }
    const json = await readJson(res);
    if (!json || json.ok !== true) {
      return {
        ok: false,
        error: 'slack_error',
        reason: (json && typeof json.error === 'string' && json.error) || 'invalid_response',
      };
    }
    return { ok: true, data: json };
  }

  return {
    listConversations(query) {
      return call('conversations.list', { query });
    },
    conversationInfo(channel) {
      return call('conversations.info', { query: { channel } });
    },
    postMessage(body) {
      return call('chat.postMessage', { body });
    },
    addReaction(body) {
      return call('reactions.add', { body });
    },
    history(query) {
      return call('conversations.history', { query });
    },
    replies(query) {
      return call('conversations.replies', { query });
    },
    listUsers(query) {
      return call('users.list', { query });
    },
    userProfile(user) {
      return call('users.profile.get', { query: { user, include_labels: 'true' } });
    },
  };
}

function retryAfter(res) {
  const h = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
  const n = Number(h);
  return h != null && Number.isFinite(n) ? n : null;
}

async function readJson(res) {
  if (!res || typeof res.json !== 'function') return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** undefined 키 제거 (모델에 빈 필드를 넘기지 않음). */
function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

/** "1234567890123456" → "1234567890.123456" (소수점 뒤 6자리). 이미 점이 있으면 그대로. */
function normalizeTs(v) {
  const s = v == null ? '' : String(v).trim();
  if (/^\d{7,}$/.test(s)) return `${s.slice(0, -6)}.${s.slice(-6)}`;
  return s;
}

/** "C01, C02,," → ['C01','C02'] */
function parseChannelIds(v) {
  if (v == null) return [];
  const list = Array.isArray(v) ? v : String(v).split(',');
  return [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
}

function channelView(c) {
  const ch = c || {};
  return compact({
    id: ch.id,
    name: ch.name,
    is_private: ch.is_private,
    is_archived: ch.is_archived,
    num_members: ch.num_members,
    topic: ch.topic ? ch.topic.value : undefined,
    purpose: ch.purpose ? ch.purpose.value : undefined,
  });
}

function messageView(m) {
  const msg = m || {};
  return compact({
    ts: msg.ts,
    user: msg.user,
    bot_id: msg.bot_id,
    subtype: msg.subtype,
    text: msg.text,
    thread_ts: msg.thread_ts,
    reply_count: msg.reply_count,
    reactions: Array.isArray(msg.reactions) ? msg.reactions.map((r) => ({ name: r.name, count: r.count })) : undefined,
    files: Array.isArray(msg.files) ? msg.files.map((f) => compact({ name: f.name, title: f.title })) : undefined,
  });
}

function userView(u) {
  const user = u || {};
  const p = user.profile || {};
  return compact({
    id: user.id,
    name: user.name,
    real_name: user.real_name || p.real_name,
    display_name: p.display_name || undefined,
    title: p.title || undefined,
    is_bot: user.is_bot,
    deleted: user.deleted,
    tz: user.tz,
  });
}

function profileView(p) {
  const prof = p || {};
  let fields;
  if (prof.fields && typeof prof.fields === 'object') {
    fields = {};
    for (const [id, f] of Object.entries(prof.fields)) {
      if (f && f.value != null && f.value !== '') fields[f.label || id] = f.value;
    }
  }
  return compact({
    real_name: prof.real_name,
    display_name: prof.display_name,
    email: prof.email,
    title: prof.title,
    phone: prof.phone,
    status_text: prof.status_text,
    status_emoji: prof.status_emoji,
    fields,
  });
}

function nextCursor(data) {
  return (data && data.response_metadata && data.response_metadata.next_cursor) || '';
}

module.exports = {
  createSlackClient,
  normalizeTs,
  parseChannelIds,
  channelView,
  messageView,
  userView,
  profileView,
  nextCursor,
};
