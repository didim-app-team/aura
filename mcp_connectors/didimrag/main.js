/**
 * Aura MCP bundle — DidimRAG 문서 검색 (nodejs). Entrypoint: main:factory
 *
 * 원본 DidimRAG MCP 래퍼(Spring AI jar, SSE)를 다시 만든 것: 도구 `search_additional_document(keywords)` →
 * 엔진 `POST /retrieve` → `formatted_content`. 저장소는 관리자 허용 목록(`allowed_stores`)에서 모델이 고른다.
 * deps 없음 — Node ≥ 22 전역 fetch (테스트는 cfg.fetchImpl 주입).
 */
'use strict';

const { TOOL_NAME, buildTools } = require('./lib/tools');
const { parseStores } = require('./lib/stores');
const { createEngineClient } = require('./lib/engine-api');

const BUILTIN = { top_k: 10, rerank: false, full_text: true, max_content_chars: 8000 };
const MAX_KEYWORDS = 2000;
const NO_DOCUMENT = 'no document found';

function str(v) {
  return v == null ? '' : String(v).trim();
}

function intIn(v, min, max, fallback) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

function bool(v, fallback) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  return fallback;
}

/** http(s) URL만, 끝 `/` 제거. 아니면 ''. */
function engineUrl(v) {
  const s = str(v).replace(/\/+$/, '');
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:' ? s : '';
  } catch {
    return '';
  }
}

function invalid(field, message) {
  return { ok: false, error: 'invalid_args', field, message };
}

function cut(text, max) {
  const s = String(text);
  return s.length > max ? { text: `${s.slice(0, max)}…`, truncated: true } : { text: s, truncated: false };
}

/** 엔진 응답 → 모델용 compact JSON. 본문은 formatted_content 하나(원본 jar와 같음), 출처는 메타만. */
function searchView(data, keywords, stores, maxChars) {
  const vs = (data && data.result && data.result.vector_search) || {};
  const contents = Array.isArray(vs.contents) ? vs.contents : [];
  const view = { ok: true, tool: TOOL_NAME, keywords, stores, count: contents.length };
  if (!contents.length) {
    view.message = NO_DOCUMENT;
    return view;
  }
  const c = cut(typeof vs.formatted_content === 'string' ? vs.formatted_content : '', maxChars);
  view.formatted_content = c.text;
  if (c.truncated) view.formatted_content_truncated = true;
  view.sources = contents.map((x) => ({ data_nm: x.data_nm, content_seq: x.content_seq, similarity: x.similarity }));
  return view;
}

/**
 * @param {object} cfg — engine_url · allowed_stores · top_k · rerank · full_text · max_content_chars (+ tests only: fetchImpl)
 * @param {object|null} secrets — { engine_token } (선택, 관리자 공통 시크릿)
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const s = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
  const baseUrl = engineUrl(c.engine_url);
  const stores = parseStores(c.allowed_stores);
  const allowed = new Set(stores.map((x) => x.name));
  const opts = {
    top_k: intIn(c.top_k, 1, 50, BUILTIN.top_k),
    rerank: bool(c.rerank, BUILTIN.rerank),
    full_text: bool(c.full_text, BUILTIN.full_text),
    max_content_chars: intIn(c.max_content_chars, 1, 100000, BUILTIN.max_content_chars),
  };
  // 토큰은 시크릿으로만 받는다 — cfg(평문)에 있어도 쓰지 않는다.
  const retrieve = baseUrl ? createEngineClient(baseUrl, str(s.engine_token), c.fetchImpl || globalThis.fetch) : null;
  const tools = buildTools(stores);

  async function search(a) {
    const keywords = str(a.keywords);
    if (!keywords) return invalid('keywords', 'keywords is required');
    if (keywords.length > MAX_KEYWORDS) return invalid('keywords', `keywords must be at most ${MAX_KEYWORDS} chars`);
    let picked = stores.map((x) => x.name);
    if (a.stores != null) {
      if (!Array.isArray(a.stores)) return invalid('stores', 'stores must be an array of store names');
      const want = [...new Set(a.stores.map(str))];
      const bad = want.find((n) => !allowed.has(n));
      if (bad !== undefined) return invalid('stores', `store not allowed: ${bad}`);
      if (want.length) picked = want;
    }
    const res = await retrieve({
      messages: [{ role: 'user', content: keywords }],
      search_store: picked,
      full_text: opts.full_text,
      rerank: opts.rerank,
      top_k: opts.top_k,
    });
    return res.ok ? searchView(res.data, keywords, picked, opts.max_content_chars) : res;
  }

  return {
    async listTools() {
      return { ok: true, tools };
    },
    async runTool(ctx) {
      const tool = ctx && ctx.tool;
      // mcp-invoke passes ctx.arguments; ctx.input kept for scaffold-style callers.
      const raw = (ctx && (ctx.arguments || ctx.input)) || {};
      const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      if (tool !== TOOL_NAME) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!retrieve) return { ok: false, error: 'config_missing', missing: ['engine_url'] };
      if (!stores.length) return { ok: false, error: 'config_missing', missing: ['allowed_stores'] };
      return search(args);
    },
  };
}

module.exports = { factory };
