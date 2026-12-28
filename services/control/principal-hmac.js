'use strict';

/**
 * Node port of crates/aura-principal HMAC verify (chat-authn-edge.md).
 * Token shape: base64url(json).hex(hmac-sha256) — not OIDC JWT.
 */

const crypto = require('crypto');

function b64urlDecode(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
  return Buffer.from(b64, 'base64');
}

function constantTimeEqHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}

/**
 * @param {string|null|undefined} authorization Bearer token
 * @param {string} secret AURA_HMAC_SECRET
 * @returns {{ ok: true, tenant_id: string, principal_id: string } | { ok: false, error: string }}
 */
function verifyHmacPrincipal(authorization, secret) {
  if (!secret || !String(secret).trim()) {
    return { ok: false, error: 'unauthorized' };
  }
  if (!authorization || !String(authorization).trim()) {
    return { ok: false, error: 'unauthorized' };
  }
  const raw = String(authorization).trim();
  const token = raw.startsWith('Bearer ')
    ? raw.slice(7)
    : raw.startsWith('bearer ')
      ? raw.slice(7)
      : raw;
  const dot = token.indexOf('.');
  if (dot <= 0 || dot === token.length - 1) {
    return { ok: false, error: 'unauthorized' };
  }
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expect = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  if (!constantTimeEqHex(sig, expect)) {
    return { ok: false, error: 'unauthorized' };
  }
  let claims;
  try {
    claims = JSON.parse(b64urlDecode(body).toString('utf8'));
  } catch {
    return { ok: false, error: 'unauthorized' };
  }
  const tenant_id = claims && String(claims.tenant_id || '').trim();
  const principal_id = claims && String(claims.principal_id || '').trim();
  if (!tenant_id || !principal_id) {
    return { ok: false, error: 'unauthorized' };
  }
  if (claims.exp != null) {
    const exp = Number(claims.exp);
    if (Number.isFinite(exp) && exp < Math.floor(Date.now() / 1000)) {
      return { ok: false, error: 'unauthorized' };
    }
  }
  return { ok: true, tenant_id, principal_id };
}

/**
 * Chat SPA paths allowed for role=user (HMAC JWT). Ops Bearer keeps full access.
 * @param {string} method
 * @param {string} path normalized, no query
 */
function isChatUserPath(method, path) {
  const m = (method || 'GET').toUpperCase();
  const p = path || '/';
  if (p === '/v1/me' && (m === 'GET' || m === 'PATCH')) return true;
  if (p === '/v1/me/groups' && m === 'GET') return true;
  // Bundle inputs: personal secrets + bindings (bundle-inputs-user-secrets.md §5.1).
  if (p === '/v1/me/secrets' && (m === 'GET' || m === 'POST')) return true;
  if (/^\/v1\/me\/secrets\/[^/]+$/.test(p) && (m === 'PUT' || m === 'DELETE')) return true;
  if (p === '/v1/me/inputs/check' && m === 'GET') return true;
  if (/^\/v1\/me\/inputs\/[0-9a-f-]{36}$/i.test(p) && (m === 'GET' || m === 'PUT')) return true;
  // Builder badges: effective approval modes and tool names, read-only (hitl-approval.md §3.6).
  if ((p === '/v1/tool-policies/effective' || p === '/v1/mcp-tools') && m === 'GET') return true;
  if (p === '/v1/chat/sessions' || p.startsWith('/v1/chat/sessions/')) return true;
  if (p === '/v1/favorites' || p.startsWith('/v1/favorites/')) return true;
  if (p === '/v1/feedback' || p.startsWith('/v1/feedback/')) return true;
  if ((p === '/v1/attachments/presign' || p === '/v1/attachments') && m === 'POST') return true;
  if (p === '/v1/sources' && (m === 'GET' || m === 'POST')) return true;
  const sourceOne = p.match(/^\/v1\/sources\/([^/]+)(?:\/(activate|publish|retire|visibility|overlays))?$/);
  if (sourceOne) {
    const sub = sourceOne[2];
    if (!sub && m === 'GET') return true;
    if (sub === 'activate' || sub === 'publish' || sub === 'retire') {
      return m === 'POST';
    }
    if (sub === 'visibility' && m === 'PUT') return true;
    if (sub === 'overlays' && m === 'GET') return true;
  }
  return false;
}

/** Same wire as aura_principal::mint_hmac_token. */
function mintHmacToken(secret, tenant_id, principal_id, expUnix) {
  return mintHmacTokenForTest(secret, tenant_id, principal_id, expUnix);
}

/** Test/helper mint — same wire as aura_principal::mint_hmac_token. */
function mintHmacTokenForTest(secret, tenant_id, principal_id, expUnix) {
  const claims = { tenant_id, principal_id };
  if (expUnix != null) claims.exp = expUnix;
  const body = Buffer.from(JSON.stringify(claims), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  const sig = crypto.createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  return `${body}.${sig}`;
}

module.exports = {
  verifyHmacPrincipal,
  isChatUserPath,
  mintHmacToken,
  mintHmacTokenForTest,
};
