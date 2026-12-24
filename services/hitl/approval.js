'use strict';

/**
 * Tool approval helpers shared by agent_invoke (first gate) and mcp_invoke (second check).
 * Contract: deploy/docs/hitl-approval.md §3 · §5. Python parity: hitl_approval.py.
 * Vectors shared with the Gateway signer: services/gateway/testdata/hitl-approval.cases.json.
 */

const crypto = require('crypto');
const fs = require('fs');

/** ConfigMap `aura-hitl` as Fission mounts it (Function CRDs have no env field). */
const FISSION_CONFIG = '/configs/default/aura-hitl';
const APPROVAL_TTL_S = 120;
const CLOCK_SKEW_S = 30;

function setting(name, env = process.env) {
  if (env[name] != null) return String(env[name]).trim();
  try {
    return fs.readFileSync(`${FISSION_CONFIG}/${name}`, 'utf8').trim();
  } catch {
    return '';
  }
}

/** off | shadow | on. Unset = off; a value that is none of these is a typo in a safety switch = on. */
function enforceMode(env) {
  const v = setting('AURA_HITL_ENFORCE', env).toLowerCase();
  return v === '' || v === 'off' || v === '0' ? 'off' : v === 'shadow' ? 'shadow' : 'on';
}

/** RFC 8785 canonical JSON. */
function jcs(v) {
  if (Array.isArray(v)) return `[${v.map(jcs).join(',')}]`;
  if (v && typeof v === 'object') {
    // Default string sort compares UTF-16 code units, as the RFC asks.
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

function argsSha256(args) {
  return crypto.createHash('sha256').update(jcs(args), 'utf8').digest('hex');
}

/**
 * Effective policy of one tool from a resolve response. `null` = it could not be read, which is not
 * the same as "no policy": callers must refuse.
 */
function policyFor(resolved, tool) {
  const p = resolved && resolved.tool_policies;
  if (!p || p.status !== 'ok' || !p.tools || typeof p.tools !== 'object') return null;
  const own = (k) => (Object.hasOwn(p.tools, k) ? p.tools[k] : null);
  const hit = own(tool) || own('*') || p.default || { mode: 'auto' };
  // An unknown mode is a denial, not a pass.
  return { ...hit, mode: hit.mode === 'auto' || hit.mode === 'required' ? hit.mode : 'deny' };
}

/** kid → key, for one or more raw Ed25519 public keys (base64, comma or space separated). */
function publicKeys(text) {
  const keys = new Map();
  for (const item of String(text || '').split(/[\s,]+/).filter(Boolean)) {
    const raw = Buffer.from(item, 'base64');
    if (raw.length !== 32) continue;
    const kid = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
    keys.set(kid, crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' }));
  }
  return keys;
}

/**
 * @param {unknown} token
 * @param {{ keys: Map<string, object>, now: number, args: object,
 *           call: {tid:string, server:string, version:string, tool:string} }} expected now = epoch seconds
 * @returns {{ error: null, claims: object } | { error: 'approval_required'|'approval_invalid' }}
 */
function verifyApproval(token, { keys, now, args, call }) {
  if (token == null) return { error: 'approval_required' };
  const invalid = { error: 'approval_invalid' };
  try {
    const [body, sig, extra] = String(token).split('.');
    if (typeof token !== 'string' || !body || !sig || extra !== undefined) return invalid;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    const key = keys.get(claims.kid);
    if (!key || !crypto.verify(null, Buffer.from(body), key, Buffer.from(sig, 'base64url'))) return invalid;
    const ok =
      claims.v === 1 &&
      (claims.decision === 'approve' || claims.decision === 'edit') &&
      Number.isInteger(claims.iat) &&
      Number.isInteger(claims.exp) &&
      claims.exp - claims.iat <= APPROVAL_TTL_S &&
      claims.iat <= now + CLOCK_SKEW_S &&
      now < claims.exp &&
      ['tid', 'server', 'version', 'tool'].every((k) => claims[k] === call[k]) &&
      claims.args_sha256 === argsSha256(args) &&
      typeof claims.jti === 'string' &&
      claims.jti !== '';
    return ok ? { error: null, claims } : invalid;
  } catch {
    return invalid;
  }
}

/** One-time use, best effort: this pod only (hitl-approval.md §5). */
function createJtiCache() {
  const used = new Map(); // jti → exp
  return function claim(jti, exp, now) {
    for (const [k, e] of used) if (e <= now) used.delete(k);
    if (used.has(jti)) return false;
    used.set(jti, exp);
    return true;
  };
}

/**
 * mcp_invoke's own check before a tool runs (§5): it does not trust that the caller asked.
 * @returns {string|null} error code, null = may run
 */
function checkCall({ resolved, req, keys, claimJti, now }) {
  const policy = policyFor(resolved, req.tool);
  if (!policy) return 'approval_policy_unavailable';
  if (policy.mode === 'deny') return 'tool_denied_by_policy';
  if (policy.mode === 'auto') return null;
  const args = req.arguments && typeof req.arguments === 'object' ? req.arguments : {};
  const call = { tid: req.principal.tenant_id, server: req.server, version: req.version, tool: req.tool };
  const { error, claims } = verifyApproval(req.approval, { keys, now, args, call });
  if (error) return error;
  return claimJti(claims.jti, claims.exp, now) ? null : 'approval_invalid';
}

/** Event in the common envelope (ARCHITECTURE §8). Its id makes the audit write idempotent. */
function hitlEvent(type, tenantId, payload, id = uuidv7()) {
  return {
    id,
    type,
    tenant_id: tenantId,
    occurred_at: new Date().toISOString(),
    payload,
    content_ref: null,
  };
}

function uuidv7() {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

module.exports = {
  setting,
  enforceMode,
  jcs,
  argsSha256,
  policyFor,
  publicKeys,
  verifyApproval,
  createJtiCache,
  checkCall,
  hitlEvent,
  uuidv7,
};
