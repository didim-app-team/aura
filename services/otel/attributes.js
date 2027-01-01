'use strict';

/**
 * OTel attribute allowlist + secret sanitization (ARCHITECTURE §9.2 · §9.9).
 * Parity: crates/aura-otel · services/otel/python · testdata/attr-policy.json.
 */

const { MASK, maskSecrets } = require('./mask');

/** Required correlation keys on every Aura span (M4 success). */
const REQUIRED_CONTEXT_KEYS = Object.freeze([
  'aura.tenant_id',
  'aura.session_id',
  'aura.run_id',
]);

/**
 * Allowlisted attribute keys. Anything else is dropped before export.
 * Query parameter attributes and connection strings are intentionally absent.
 */
const ALLOWED_ATTR_KEYS = new Set([
  ...REQUIRED_CONTEXT_KEYS,
  'session.id',
  'openinference.span.kind',
  'aura.agent.name',
  'aura.agent.version',
  'aura.policy.result',
  'aura.error.code',
  'faas.name',
  'aura.function.name',
  'aura.rpc.subject',
  'messaging.system.name',
  'messaging.operation.name',
  'messaging.destination.name',
  'db.system.name',
  'db.operation.name',
  'db.query.summary',
  'db.query.text',
  'db.response.returned_rows',
  'server.address',
  'server.port',
  'error.type',
  'aura.mcp.server',
  'aura.mcp.version',
  'aura.mcp.tool',
  'llm.model_name',
  'llm.provider',
  'llm.token_count.prompt',
  'llm.token_count.completion',
  'llm.token_count.total',
  'llm.ttft_ms',
  'llm.tpot_ms',
  'aura.llm.route',
  'aura.llm.fallback_used',
  'aura.llm.cache_hit',
  'aura.nopsy.request_id',
  'aura.nopsy.resolved_model',
  'aura.nopsy.backend_pool',
  'llm.engine.kind',
  'llm.engine.kv_cache_usage_ratio',
  'llm.engine.queue_waiting',
]);

/** Prompt/response content — exported only for tenant opt-in (§9.9). */
const CONTENT_ATTR_KEYS = new Set([
  'input.value',
  'output.value',
  'input.mime_type',
  'output.mime_type',
]);
const CONTENT_ATTR_PREFIXES = Object.freeze(['llm.input_messages.', 'llm.output_messages.']);
const MAX_CONTENT_CHARS = 8192;

const SENSITIVE_VALUE =
  /\b(postgres(ql)?:\/\/[^\s"']+|Bearer\s+[A-Za-z0-9._~+/=-]+|sk-[A-Za-z0-9_-]{8,})\b/i;
const SENSITIVE_VALUE_ALL = new RegExp(SENSITIVE_VALUE.source, 'gi');

function isContentKey(key) {
  return CONTENT_ATTR_KEYS.has(key) || CONTENT_ATTR_PREFIXES.some((p) => key.startsWith(p));
}

function redactContent(raw) {
  if (typeof raw !== 'string') return raw;
  const redacted = raw.replace(SENSITIVE_VALUE_ALL, MASK);
  const chars = Array.from(redacted);
  return chars.length > MAX_CONTENT_CHARS ? chars.slice(0, MAX_CONTENT_CHARS).join('') : redacted;
}

/**
 * Keep only allowlisted scalar keys; run maskSecrets first (defense in depth).
 * Content keys survive only with `captureContent`, redacted and truncated.
 * @param {Record<string, unknown>} attrs
 * @param {{ captureContent?: boolean }} [opts]
 * @returns {Record<string, string|number|boolean>}
 */
function sanitizeAttributes(attrs, opts = {}) {
  if (attrs == null || typeof attrs !== 'object' || Array.isArray(attrs)) {
    return {};
  }
  const captureContent = opts.captureContent === true;
  const masked = maskSecrets(attrs);
  const out = {};
  for (const [key, raw] of Object.entries(masked)) {
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'object') continue; // only scalar attrs on the wire
    if (isContentKey(key)) {
      if (captureContent) out[key] = redactContent(raw);
      continue;
    }
    if (!ALLOWED_ATTR_KEYS.has(key)) continue;
    out[key] = raw;
  }
  return out;
}

function fail(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Strict check, in order: disallowed key → missing correlation id → residual
 * plaintext secret in non-content values.
 * @param {Record<string, unknown>} attrs
 * @param {{ captureContent?: boolean }} [opts]
 * @returns {Record<string, string|number|boolean>}
 */
function assertSafeAttributes(attrs, opts = {}) {
  if (attrs && typeof attrs === 'object') {
    for (const key of Object.keys(attrs)) {
      if (!ALLOWED_ATTR_KEYS.has(key) && !isContentKey(key)) {
        throw fail(`disallowed_attr:${key}`, 'disallowed_attr');
      }
    }
  }
  const clean = sanitizeAttributes(attrs, opts);
  for (const key of REQUIRED_CONTEXT_KEYS) {
    if (clean[key] === undefined || clean[key] === null || clean[key] === '') {
      throw fail(`missing_context:${key}`, 'missing_context');
    }
  }
  for (const [key, value] of Object.entries(clean)) {
    if (isContentKey(key)) continue;
    if (SENSITIVE_VALUE.test(JSON.stringify(value))) {
      throw fail('plaintext_secret_in_attributes', 'plaintext');
    }
  }
  return clean;
}

module.exports = {
  ALLOWED_ATTR_KEYS,
  CONTENT_ATTR_KEYS,
  CONTENT_ATTR_PREFIXES,
  MAX_CONTENT_CHARS,
  REQUIRED_CONTEXT_KEYS,
  isContentKey,
  sanitizeAttributes,
  assertSafeAttributes,
};
