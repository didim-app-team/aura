'use strict';

/**
 * 도구 인자 → Tavily 요청 본문.
 * - 허용 필드만 보낸다(원본은 LLM 인자를 그대로 전달 → 모르는 필드·빈 값으로 400).
 * - 빈 문자열·빈 배열(스키마 default로 LLM이 자주 채움)은 "안 줌"으로 본다.
 * - enum·숫자 위반은 Tavily 호출 전에 { ok:false, error:'invalid_argument', field } 로 돌려준다.
 */

const { DEPTHS, TOPICS, TIME_RANGES, FORMATS, CATEGORIES, COUNTRIES } = require('./tools');

class ArgError extends Error {
  constructor(result) {
    super(result.error);
    this.result = result;
  }
}

function invalid(field, extra) {
  return new ArgError({ ok: false, error: 'invalid_argument', field, ...extra });
}

function given(v) {
  if (v === undefined || v === null) return false;
  if (typeof v === 'string' && v.trim() === '') return false;
  if (Array.isArray(v) && v.length === 0) return false;
  return true;
}

function str(v) {
  return v == null ? '' : String(v).trim();
}

function pickEnum(a, field, allowed, { lower = false } = {}) {
  if (!given(a[field])) return undefined;
  const v = lower ? str(a[field]).toLowerCase() : str(a[field]);
  if (!allowed.includes(v)) {
    // country 목록은 길어서 allowed를 싣지 않는다.
    throw invalid(field, allowed.length > 20 ? { message: `unsupported ${field}` } : { allowed });
  }
  return v;
}

function pickInt(a, field, { min = 1, max } = {}) {
  if (!given(a[field])) return undefined;
  const n = Number(a[field]);
  if (!Number.isFinite(n)) throw invalid(field, { message: `${field} must be a number` });
  const i = Math.trunc(n);
  if (i < min) throw invalid(field, { message: `${field} must be >= ${min}` });
  return max != null ? Math.min(max, i) : i;
}

function pickBool(a, field) {
  if (a[field] === undefined || a[field] === null || a[field] === '') return undefined;
  if (typeof a[field] === 'boolean') return a[field];
  if (a[field] === 'true') return true;
  if (a[field] === 'false') return false;
  throw invalid(field, { message: `${field} must be boolean` });
}

function pickStrArray(a, field) {
  if (!given(a[field])) return undefined;
  const list = (Array.isArray(a[field]) ? a[field] : [a[field]]).map(str).filter(Boolean);
  return list.length ? list : undefined;
}

function pickCategories(a) {
  const list = pickStrArray(a, 'categories');
  if (!list) return undefined;
  const bad = list.filter((c) => !CATEGORIES.includes(c));
  if (bad.length) throw invalid('categories', { allowed: CATEGORIES });
  return list;
}

/** undefined 값을 뺀 평평한 객체 */
function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

// ---- 날짜 정규화 (원본 규칙 유지) ----

function ymd(v) {
  if (!given(v)) return undefined;
  const s = str(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return undefined;
  return Number.isNaN(Date.parse(`${s}T00:00:00Z`)) ? undefined : s;
}

function utcMs(s) {
  return Date.parse(`${s}T00:00:00Z`);
}

function msToYmd(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * - YYYY-MM-DD만 유지(시각이 붙으면 잘라냄 · 해석 불가면 버림)
 * - start_date가 미래면 start/end 모두 버림
 * - start_date === end_date면 start를 하루 앞당김(Tavily는 같은 날짜 범위를 빈 결과/400으로 처리)
 */
function normalizeDates(start, end, now = new Date()) {
  let s = ymd(start);
  let e = ymd(end);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (s && utcMs(s) > today) return { start_date: undefined, end_date: undefined };
  if (s && e && s === e) s = msToYmd(utcMs(s) - 86_400_000);
  return { start_date: s, end_date: e };
}

// ---- 도구별 본문 ----

function searchBody(a, defaults) {
  const query = str(a.query);
  if (!query) throw new ArgError({ ok: false, error: 'query_required' });

  const country = pickEnum(a, 'country', COUNTRIES, { lower: true });
  // country는 general 전용 → topic 강제 (원본 동작).
  let topic = pickEnum(a, 'topic', TOPICS) || 'general';
  if (country) topic = 'general';

  const { start_date, end_date } = normalizeDates(a.start_date, a.end_date);
  let days = pickInt(a, 'days', { min: 1 });
  // days는 news 전용이고 start/end_date와 동시 사용 불가 (원본 동작).
  if (topic !== 'news' || start_date || end_date) days = undefined;

  return compact({
    query,
    search_depth: pickEnum(a, 'search_depth', DEPTHS) || defaults.search_depth,
    topic,
    days,
    time_range: pickEnum(a, 'time_range', TIME_RANGES),
    start_date,
    end_date,
    max_results: pickInt(a, 'max_results', { min: 1, max: 20 }) || defaults.max_results,
    include_answer: pickBool(a, 'include_answer'),
    include_images: pickBool(a, 'include_images'),
    include_image_descriptions: pickBool(a, 'include_image_descriptions'),
    include_raw_content: pickBool(a, 'include_raw_content'),
    include_domains: pickStrArray(a, 'include_domains'),
    exclude_domains: pickStrArray(a, 'exclude_domains'),
    country,
    include_favicon: pickBool(a, 'include_favicon'),
  });
}

function extractBody(a, defaults) {
  const urls = pickStrArray(a, 'urls');
  if (!urls) throw new ArgError({ ok: false, error: 'urls_required' });
  return compact({
    urls,
    extract_depth: pickEnum(a, 'extract_depth', DEPTHS) || defaults.extract_depth,
    include_images: pickBool(a, 'include_images'),
    format: pickEnum(a, 'format', FORMATS),
    include_favicon: pickBool(a, 'include_favicon'),
  });
}

function siteBody(a) {
  const url = str(a.url);
  if (!url) throw new ArgError({ ok: false, error: 'url_required' });
  return {
    url,
    max_depth: pickInt(a, 'max_depth'),
    max_breadth: pickInt(a, 'max_breadth'),
    limit: pickInt(a, 'limit'),
    instructions: given(a.instructions) ? str(a.instructions) : undefined,
    select_paths: pickStrArray(a, 'select_paths'),
    select_domains: pickStrArray(a, 'select_domains'),
    allow_external: pickBool(a, 'allow_external'),
    categories: pickCategories(a),
  };
}

function crawlBody(a, defaults) {
  return compact({
    ...siteBody(a),
    extract_depth: pickEnum(a, 'extract_depth', DEPTHS) || defaults.extract_depth,
    format: pickEnum(a, 'format', FORMATS),
    include_favicon: pickBool(a, 'include_favicon'),
  });
}

function mapBody(a) {
  return compact(siteBody(a));
}

module.exports = { ArgError, searchBody, extractBody, crawlBody, mapBody, normalizeDates };
