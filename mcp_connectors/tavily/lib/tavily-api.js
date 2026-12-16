'use strict';

/**
 * api.tavily.com 호출 — POST JSON 한 번.
 * 인증은 원본과 같이 `Authorization: Bearer <key>` 헤더(본문 api_key 미사용).
 * 오류는 { ok:false, error:'upstream_error', status, message } 로 돌려주고 키 문자열은 지운다.
 */

const API = 'https://api.tavily.com';

async function readJson(res) {
  if (!res || typeof res.json !== 'function') return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** Tavily 오류 본문: { detail: { error } } · { detail: "..." } · { error } · { message } */
function errorMessage(status, json) {
  if (status === 401) return 'Invalid API key';
  if (status === 429) return 'Usage limit exceeded';
  const d = json && json.detail;
  const msg =
    (d && typeof d === 'object' && typeof d.error === 'string' && d.error) ||
    (typeof d === 'string' && d) ||
    (json && typeof json.error === 'string' && json.error) ||
    (json && typeof json.message === 'string' && json.message) ||
    `HTTP ${status}`;
  return msg.slice(0, 500);
}

function scrub(text, key) {
  return key ? String(text).split(key).join('[redacted]') : String(text);
}

/**
 * @param {string} apiKey
 * @param {typeof fetch} fetchImpl
 */
function createTavilyClient(apiKey, fetchImpl) {
  return async function post(path, body) {
    let res;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          'x-client-source': 'MCP',
        },
        body: JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: 'upstream_error', status: 0, message: 'network_error' };
    }
    const json = await readJson(res);
    if (!res.ok) {
      return { ok: false, error: 'upstream_error', status: res.status, message: scrub(errorMessage(res.status, json), apiKey) };
    }
    return { ok: true, data: json || {} };
  };
}

module.exports = { createTavilyClient };
