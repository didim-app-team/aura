/**
 * Aura MCP bundle — Tavily (nodejs). Entrypoint: main:factory
 *
 * agent-builder tavily 서버 이식: 도구 이름(tavily-search · tavily-extract · tavily-crawl · tavily-map)과
 * 입력 필드는 그대로, API 키는 agent-builder PG 대신 Aura 번들 입력 항목(시크릿 tavily_api_key)에서 받는다.
 * deps 없음 — Node ≥ 22 전역 fetch (테스트는 cfg.fetchImpl 주입).
 */
'use strict';

const { TOOLS, DEPTHS } = require('./lib/tools');
const { ArgError, searchBody, extractBody, crawlBody, mapBody } = require('./lib/args');
const { createTavilyClient } = require('./lib/tavily-api');
const { searchView, extractView, crawlView, mapView } = require('./lib/views');

const BUILTIN = { search_depth: 'basic', max_results: 10, extract_depth: 'basic', max_content_chars: 3000 };
// crawl은 페이지가 많아(limit 기본 50) 페이지당 본문을 더 짧게 자른다.
const CRAWL_PAGE_CHARS = 1000;

function str(v) {
  return v == null ? '' : String(v).trim();
}

function intIn(v, min, max, fallback) {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** 관리자 기본값(cfg) — 잘못된 값은 매 호출을 실패시키지 않고 내장 기본값으로 대체. */
function readDefaults(c) {
  return {
    search_depth: DEPTHS.includes(str(c.search_depth)) ? str(c.search_depth) : BUILTIN.search_depth,
    max_results: intIn(c.max_results, 1, 20, BUILTIN.max_results),
    extract_depth: DEPTHS.includes(str(c.extract_depth)) ? str(c.extract_depth) : BUILTIN.extract_depth,
    max_content_chars: intIn(c.max_content_chars, 1, 100000, BUILTIN.max_content_chars),
  };
}

/**
 * @param {object} cfg — search_depth · max_results · extract_depth · max_content_chars (+ tests only: fetchImpl)
 * @param {object|null} secrets — { tavily_api_key } selected by mcp-invoke (관리자 공통 또는 사용자 개인)
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const s = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
  const defaults = readDefaults(c);
  const fetchImpl = c.fetchImpl || globalThis.fetch;
  // 키는 시크릿으로만 받는다 — cfg(평문)에 있어도 쓰지 않는다.
  const apiKey = str(s.tavily_api_key);
  const post = apiKey ? createTavilyClient(apiKey, fetchImpl) : null;

  const handlers = {
    'tavily-search': async (a) => {
      const res = await post('/search', searchBody(a, defaults));
      return res.ok ? searchView(res.data, defaults.max_content_chars) : res;
    },
    'tavily-extract': async (a) => {
      const res = await post('/extract', extractBody(a, defaults));
      return res.ok ? extractView(res.data, defaults.max_content_chars) : res;
    },
    'tavily-crawl': async (a) => {
      const res = await post('/crawl', crawlBody(a, defaults));
      return res.ok ? crawlView(res.data, Math.min(defaults.max_content_chars, CRAWL_PAGE_CHARS)) : res;
    },
    'tavily-map': async (a) => {
      const res = await post('/map', mapBody(a));
      return res.ok ? mapView(res.data) : res;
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
      const args = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const handler = Object.prototype.hasOwnProperty.call(handlers, tool) ? handlers[tool] : null;
      if (!handler) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!post) return { ok: false, error: 'secrets_unresolved', missing: ['tavily_api_key'] };
      try {
        return await handler(args);
      } catch (err) {
        if (err instanceof ArgError) return err.result;
        throw err;
      }
    },
  };
}

module.exports = { factory, TOOLS };
