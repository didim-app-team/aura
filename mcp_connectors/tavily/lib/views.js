'use strict';

/** Tavily 응답 → 모델용 compact JSON (원본은 사람이 읽는 텍스트로 포맷). */

function cut(text, max) {
  const s = String(text);
  return s.length > max ? { text: `${s.slice(0, max)}…`, truncated: true } : { text: s, truncated: false };
}

function withRaw(out, raw, max) {
  if (typeof raw !== 'string' || !raw) return out;
  const c = cut(raw, max);
  out.raw_content = c.text;
  if (c.truncated) out.raw_content_truncated = true;
  return out;
}

function list(v) {
  return Array.isArray(v) ? v : [];
}

function imageView(img) {
  if (typeof img === 'string') return { url: img };
  if (img && typeof img === 'object' && img.url) {
    return img.description ? { url: img.url, description: img.description } : { url: img.url };
  }
  return null;
}

function searchView(data, maxChars) {
  const results = list(data.results).map((r) => {
    const out = { title: r.title, url: r.url, content: r.content, score: r.score };
    if (r.published_date) out.published_date = r.published_date;
    if (r.favicon) out.favicon = r.favicon;
    return withRaw(out, r.raw_content, maxChars);
  });
  const view = { ok: true, tool: 'tavily-search', query: data.query };
  if (data.answer) view.answer = data.answer;
  view.count = results.length;
  view.results = results;
  const images = list(data.images).map(imageView).filter(Boolean);
  if (images.length) view.images = images;
  if (Array.isArray(data.follow_up_questions) && data.follow_up_questions.length) {
    view.follow_up_questions = data.follow_up_questions;
  }
  return view;
}

function extractView(data, maxChars) {
  const results = list(data.results).map((r) => {
    const out = withRaw({ url: r.url }, r.raw_content, maxChars);
    if (Array.isArray(r.images) && r.images.length) out.images = r.images;
    if (r.favicon) out.favicon = r.favicon;
    return out;
  });
  const view = { ok: true, tool: 'tavily-extract', count: results.length, results };
  const failed = list(data.failed_results).map((f) => ({ url: f.url, error: f.error }));
  if (failed.length) view.failed_results = failed;
  return view;
}

function crawlView(data, maxChars) {
  const results = list(data.results).map((p) => {
    const out = withRaw({ url: p.url }, p.raw_content, maxChars);
    if (p.favicon) out.favicon = p.favicon;
    return out;
  });
  return { ok: true, tool: 'tavily-crawl', base_url: data.base_url, count: results.length, results };
}

function mapView(data) {
  const urls = list(data.results).map(String);
  return { ok: true, tool: 'tavily-map', base_url: data.base_url, count: urls.length, urls };
}

module.exports = { searchView, extractView, crawlView, mapView };
