'use strict';

/**
 * DidimRAG 엔진 `POST /retrieve` 호출 — 원본 MCP 래퍼 jar와 같은 본문.
 * 토큰(선택)은 `Authorization: Bearer <token>`. 오류는 { ok:false, error:'upstream_error', status, message }로
 * 돌려주고 토큰 문자열은 지운다. Node fetch는 `Upgrade: h2c`를 붙이지 않아 jar 앞의 nginx 사이드카가 필요 없다.
 */

const TIMEOUT_MS = 60000;

async function readJson(res) {
  if (!res || typeof res.json !== 'function') return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/** FastAPI 오류 본문: { detail: "..." } · { detail: [{ msg }] } · { message } */
function errorMessage(status, json) {
  if (status === 401) return 'Unauthorized';
  if (status === 403) return 'Forbidden';
  const d = json && json.detail;
  const first = Array.isArray(d) && d[0] && typeof d[0].msg === 'string' ? d[0].msg : '';
  const msg =
    (typeof d === 'string' && d) ||
    first ||
    (json && typeof json.message === 'string' && json.message) ||
    `HTTP ${status}`;
  return msg.slice(0, 500);
}

function scrub(text, token) {
  return token ? String(text).split(token).join('[redacted]') : String(text);
}

function timeoutSignal() {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(TIMEOUT_MS)
    : undefined;
}

/**
 * @param {string} baseUrl — engine_url (끝 `/` 제거됨)
 * @param {string} token — '' 이면 Authorization 헤더 없음
 * @param {typeof fetch} fetchImpl
 */
function createEngineClient(baseUrl, token, fetchImpl) {
  return async function retrieve(body) {
    const headers = { accept: 'application/json', 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetchImpl(`${baseUrl}/retrieve`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: timeoutSignal(),
      });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      return { ok: false, error: 'upstream_error', status: 0, message: timedOut ? 'timeout' : 'network_error' };
    }
    const json = await readJson(res);
    if (!res.ok) {
      return { ok: false, error: 'upstream_error', status: res.status, message: scrub(errorMessage(res.status, json), token) };
    }
    if (json && json.success === false) {
      return { ok: false, error: 'upstream_error', status: res.status, message: scrub(errorMessage(res.status, json), token) };
    }
    return { ok: true, data: json || {} };
  };
}

module.exports = { createEngineClient };
