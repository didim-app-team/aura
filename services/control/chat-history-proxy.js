'use strict';

/**
 * Proxy Chat History HTTP to aura-memory-recall (chat-history-memory.md).
 * SPA calls /v1/chat/sessions* via admin-ui nginx → control-admin.
 */

const DEFAULT_BASE =
  process.env.AURA_MEMORY_RECALL_URL ||
  'http://aura-memory-recall.aura.svc.cluster.local:8080';

/**
 * @param {object} opts
 * @param {string} opts.method
 * @param {string} opts.path pathname starting with /v1/chat/
 * @param {object} opts.headers
 * @param {object} [opts.body]
 * @param {typeof fetch} [opts.fetchImpl]
 */
async function proxyChatHistory(opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const base = String(opts.base || DEFAULT_BASE).replace(/\/$/, '');
  const path = opts.path || '/v1/chat/sessions';
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = {
    'content-type': 'application/json',
  };
  const incoming = opts.headers || {};
  for (const key of [
    'authorization',
    'x-aura-tenant-id',
    'x-aura-principal-id',
  ]) {
    const v = incoming[key] || incoming[key.toLowerCase()];
    if (v) headers[key] = Array.isArray(v) ? v[0] : String(v);
  }
  const init = { method: (opts.method || 'GET').toUpperCase(), headers };
  if (init.method !== 'GET' && init.method !== 'HEAD' && opts.body != null) {
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetchImpl(url, init);
  let body = {};
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { error: 'invalid_upstream_json', detail: text.slice(0, 200) };
    }
  }
  return { status: res.status, body };
}

module.exports = { proxyChatHistory, DEFAULT_BASE };
