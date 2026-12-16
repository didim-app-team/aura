'use strict';

/**
 * 범용 실행기: 도구 표(lib/tools.js) 한 줄 + 인자 → Notion REST 요청 1회.
 * 원본(openapi-client-axios)과 같은 분배 규칙 — path 파라미터는 URL, query 파라미터는 쿼리스트링,
 * 나머지 선언된 body 속성은 JSON body. 선언되지 않은 인자는 보내지 않는다.
 * 토큰은 헤더에만 넣고 결과·오류에는 절대 싣지 않는다.
 */

const API_BASE = 'https://api.notion.com';
const USER_AGENT = 'aura-mcp-notion';

// Notion URL(…/Title-<32hex>?…) 또는 하이픈 UUID에서 ID 추출 — 모델이 링크를 그대로 넘기는 경우.
const URL_ID_RE = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f])/i;

function str(v) {
  return v == null ? '' : String(v).trim();
}

function pathValue(name, raw) {
  const v = str(raw);
  if (name !== 'property_id' && /^https?:\/\//i.test(v)) {
    let pathname = '';
    try {
      pathname = new URL(v).pathname;
    } catch {
      return v;
    }
    const m = pathname.match(URL_ID_RE);
    if (m) return m[1];
  }
  return v;
}

/**
 * 모델이 흔히 보내는 직렬화 변형을 스키마 최상위 type에 맞춘다:
 * 객체/배열을 JSON 문자열로("[{...}]"), 숫자·불리언을 문자열로("10", "true").
 */
function coerce(value, schema) {
  const type = schema && schema.type;
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if ((type === 'object' || type === 'array') && /^[[{]/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      return value;
    }
  }
  if ((type === 'integer' || type === 'number') && s !== '' && Number.isFinite(Number(s))) return Number(s);
  if (type === 'boolean' && (s === 'true' || s === 'false')) return s === 'true';
  return value;
}

function has(obj, k) {
  return Object.prototype.hasOwnProperty.call(obj, k) && obj[k] !== undefined && obj[k] !== null;
}

/**
 * update-a-block: 스펙의 `type` 속성은 "블록 type 키"의 자리표시자다. 원본은 `{ "type": {...} }`를
 * 그대로 보내 Notion이 거부했다. `{ type: { to_do: {...} } }` → `{ to_do: {...} }`,
 * `{ type: "to_do", to_do: {...} }` → `{ to_do: {...} }`로 펼친다.
 */
function unfoldBlockType(args, body) {
  const t = args.type;
  delete body.type;
  if (t && typeof t === 'object' && !Array.isArray(t)) {
    Object.assign(body, t);
  } else if (typeof t === 'string' && t && args[t] && typeof args[t] === 'object') {
    body[t] = args[t];
  }
}

/** request_id · 빈 type 자리표시자(page_or_database: {} 등)를 뺀다. */
function compact(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { data: json };
  const out = {};
  for (const [k, v] of Object.entries(json)) {
    if (k === 'request_id') continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0 && k !== 'properties') continue;
    out[k] = v;
  }
  return out;
}

async function readJson(res) {
  if (!res || typeof res.json !== 'function') return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * @param {{ token: string, notionVersion: string, fetchImpl: typeof fetch }} opts
 */
function createExecutor({ token, notionVersion, fetchImpl }) {
  /**
   * @param {object} op lib/tools.js 항목
   * @param {object} args 도구 인자
   */
  return async function execute(op, args) {
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const props = op.inputSchema.properties || {};

    let path = op.path;
    for (const name of op.pathParams) {
      const v = pathValue(name, a[name]);
      if (!v) return { ok: false, error: `${name}_required`, tool: op.name };
      path = path.replace(`{${name}}`, encodeURIComponent(v));
    }

    const url = new URL(`${API_BASE}${path}`);
    for (const name of op.queryParams) {
      if (!has(a, name) || a[name] === '') continue;
      const v = a[name];
      if (Array.isArray(v)) for (const item of v) url.searchParams.append(name, String(item));
      else url.searchParams.set(name, String(v));
    }

    let body;
    if (op.bodyParams.length) {
      body = {};
      for (const name of op.bodyParams) {
        if (has(a, name)) body[name] = coerce(a[name], props[name]);
      }
      if (op.name === 'API-update-a-block') unfoldBlockType(a, body);
    }

    const headers = {
      authorization: `Bearer ${token}`,
      'notion-version': notionVersion,
      accept: 'application/json',
      'user-agent': USER_AGENT,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res;
    try {
      res = await fetchImpl(url, {
        method: op.method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      // 예외 메시지에는 헤더가 섞일 수 있어 싣지 않는다.
      return { ok: false, error: 'upstream_error', tool: op.name, status: 0, reason: 'network_error' };
    }
    const json = await readJson(res);
    if (!res.ok) {
      const e = json && typeof json === 'object' ? json : {};
      const out = { ok: false, error: 'upstream_error', tool: op.name, status: res.status };
      if (typeof e.code === 'string') out.code = e.code;
      if (typeof e.message === 'string') out.message = e.message;
      return out;
    }
    return { ok: true, tool: op.name, ...compact(json || {}) };
  };
}

module.exports = { createExecutor, coerce, compact, API_BASE };
