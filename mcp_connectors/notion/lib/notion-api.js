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

/**
 * 페이지·블록 본문 정규화 — 모델이 자주 틀리는 형태를 Notion 요청 형태로 고친다.
 * 스키마는 일부러 느슨하다(lib/schema-overrides.js: 런타임이 호출 전에 상세 없이 거부하므로).
 * 모르는 형태는 건드리지 않고 Notion의 상세 400에 맡긴다.
 */
const TEXT_BLOCKS = new Set([
  'paragraph', 'heading_1', 'heading_2', 'heading_3', 'bulleted_list_item',
  'numbered_list_item', 'quote', 'to_do', 'code', 'callout', 'toggle',
]);
const BLOCK_TYPES = new Set([...TEXT_BLOCKS, 'divider']);
const PARENT_ID_KEYS = ['page_id', 'database_id', 'data_source_id'];

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

/** `"\"<id>\""` · Notion 링크 → ID. ID에는 따옴표가 없으므로 감싼 따옴표는 직렬화 잔여물이다. */
function cleanId(v) {
  if (typeof v !== 'string') return v;
  let s = v.trim().replace(/^"+|"+$/g, '');
  if (/^https?:\/\//i.test(s)) s = pathValue('id', s);
  return s;
}

/** 문자열 · `{content}` · `{plain_text}` · `{type:"text",content}` · `{text:{type,…}}` → `{type:"text",text:{content}}`. */
function richTextItem(r) {
  if (typeof r === 'string') return { type: 'text', text: { content: r } };
  if (!isObj(r)) return r;
  const rType = typeof r.type === 'string' ? r.type.replace(/^"+|"+$/g, '') : r.type;
  if (rType && rType !== 'text') return r; // mention · equation
  const out = { ...r };
  let text = out.text;
  if (typeof text === 'string') text = { content: text };
  if (!isObj(text)) {
    const content = typeof out.content === 'string' ? out.content : out.plain_text;
    if (typeof content !== 'string') return r;
    text = { content };
  } else {
    text = { ...text };
    delete text.type;
    // link 문자열: URL → {url} · "null"/"" 등 → 없음 (null·객체는 Notion이 받으므로 그대로)
    if (typeof text.link === 'string') {
      const l = text.link.trim();
      if (/^https?:\/\//i.test(l)) text.link = { url: l };
      else delete text.link;
    }
    if (typeof text.content !== 'string' && typeof text.plain_text === 'string') text.content = text.plain_text;
    delete text.plain_text;
  }
  delete out.content;
  delete out.plain_text;
  return { ...out, type: 'text', text };
}

function richText(v) {
  if (typeof v === 'string') return [richTextItem(v)];
  return Array.isArray(v) ? v.map(richTextItem) : v;
}

/** 페이지 properties: title · rich_text 값의 각 run을 고친다. 다른 타입 값은 그대로. */
function normalizeProperties(props) {
  if (!isObj(props)) return props;
  const out = {};
  for (const [k, v] of Object.entries(props)) {
    if (isObj(v) && Array.isArray(v.title)) out[k] = { ...v, title: richText(v.title) };
    else if (isObj(v) && Array.isArray(v.rich_text)) out[k] = { ...v, rich_text: richText(v.rich_text) };
    else out[k] = v;
  }
  return out;
}

/** `{paragraph:{type,…}}` · `type` 없음 · `properties.title`/`text`로 온 본문 → `{type,<type>:{rich_text}}`. */
function normalizeBlock(b) {
  if (!isObj(b)) return b;
  let type = typeof b.type === 'string' ? b.type.replace(/^"+|"+$/g, '') : null;
  if (!type || !(type in b)) {
    const keys = Object.keys(b).filter((k) => BLOCK_TYPES.has(k));
    if (keys.length === 1) type = keys[0];
  }
  if (!type || !BLOCK_TYPES.has(type)) return b;
  const out = { ...b, type };
  let body = isObj(b[type]) ? { ...b[type] } : {};
  delete body.type;
  if (TEXT_BLOCKS.has(type)) {
    if (body.rich_text === undefined) {
      const alt = body.text ?? (isObj(b.properties) ? b.properties.rich_text ?? b.properties.title : undefined);
      if (alt !== undefined) body.rich_text = alt;
      delete body.text;
      if (alt !== undefined && isObj(b.properties)) delete out.properties;
    }
    if (body.rich_text !== undefined) body.rich_text = richText(body.rich_text);
    if (Array.isArray(body.children)) body.children = body.children.map(normalizeBlock);
  }
  out[type] = body;
  return out;
}

/** body 안의 모든 rich text `text` 객체 (properties의 title·rich_text · children 재귀). */
function textNodes(body) {
  const out = [];
  const runs = (arr) => Array.isArray(arr) && arr.forEach((r) => isObj(r) && isObj(r.text) && out.push(r.text));
  const blocks = (arr) => Array.isArray(arr) && arr.forEach((b) => {
    const inner = isObj(b) && typeof b.type === 'string' && isObj(b[b.type]) ? b[b.type] : null;
    if (inner) { runs(inner.rich_text); blocks(inner.children); }
  });
  if (isObj(body.properties)) {
    for (const v of Object.values(body.properties)) if (isObj(v)) { runs(v.title); runs(v.rich_text); }
  }
  blocks(body.children);
  return out;
}

const WRAPPED_RE = /^"[^"]*"$/;

/**
 * 직렬화 잔여물: gemma 도구 호출 파서가 중첩 인자의 문자열을 통째로 따옴표에 한 번 더 싼다
 * (`"\"주간 회의 메모\""`). 한 요청의 텍스트가 **전부** 그렇게 싸여 있을 때만 벗긴다 —
 * 일부만 따옴표인 정상 입력(인용 블록 등)은 그대로.
 */
function unwrapQuotedRuns(body) {
  const nodes = textNodes(body).filter((t) => typeof t.content === 'string');
  if (!nodes.length || !nodes.every((t) => WRAPPED_RE.test(t.content))) return;
  for (const t of nodes) t.content = t.content.slice(1, -1);
}

/** `{property:{object:"page"}}` · `{object:"page"}` · `"pages"` 등 → `{property:"object",value}` · 못 고치면 undefined. */
function searchFilter(f) {
  const pick = (v) => {
    const s = typeof v === 'string' ? v.trim().replace(/^"+|"+$/g, '').toLowerCase().replace(/s$/, '') : '';
    return s === 'page' || s === 'database' ? s : null;
  };
  const value = typeof f === 'string' ? pick(f)
    : !isObj(f) ? null
    : pick(f.value) || pick(f.object) || (isObj(f.property) ? pick(f.property.object) : null);
  if (isObj(f) && typeof f.property === 'string' && f.property !== 'object') return undefined;
  return value ? { property: 'object', value } : undefined;
}

/** sort: direction 축약(asc/desc) 보정 · timestamp는 last_edited_time만 · 못 고치면 undefined. */
function searchSort(v) {
  if (!isObj(v)) return undefined;
  const d = String(v.direction || 'descending').toLowerCase();
  const direction = d.startsWith('asc') ? 'ascending' : d.startsWith('desc') ? 'descending' : null;
  const ts = v.timestamp == null ? 'last_edited_time' : String(v.timestamp);
  if (!direction || ts !== 'last_edited_time') return undefined;
  return { direction, timestamp: ts };
}

function normalizeBody(opName, body) {
  if (opName === 'API-post-search') {
    for (const [k, fix] of [['filter', searchFilter], ['sort', searchSort]]) {
      if (!(k in body)) continue;
      const v = fix(body[k]);
      if (v === undefined) delete body[k];
      else body[k] = v;
    }
  }
  if (opName === 'API-post-page' && typeof body.parent === 'string') body.parent = { page_id: body.parent };
  if (opName === 'API-post-page' && isObj(body.parent)) {
    body.parent = { ...body.parent };
    for (const k of PARENT_ID_KEYS) if (k in body.parent) body.parent[k] = cleanId(body.parent[k]);
  }
  if ((opName === 'API-post-page' || opName === 'API-patch-page') && body.properties !== undefined) {
    body.properties = normalizeProperties(body.properties);
  }
  if ((opName === 'API-post-page' || opName === 'API-patch-block-children') && Array.isArray(body.children)) {
    body.children = body.children.map(normalizeBlock);
  }
  if (['API-post-page', 'API-patch-page', 'API-patch-block-children'].includes(opName)) unwrapQuotedRuns(body);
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
      normalizeBody(op.name, body);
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
