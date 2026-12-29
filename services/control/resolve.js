'use strict';

/**
 * svc-control resolve wire helpers (M3+ overlay key/value + visibility parity).
 * Contract: ARCHITECTURE §1 #6·#11·#12 · deploy/docs/svc-control-resolve.md
 */

const KINDS = new Set(['agent', 'mcp']);
const RUNTIMES = new Set(['nodejs', 'python', 'custom']);
const DEFAULT_RUNTIME = 'nodejs';
const DEFAULT_USER_SECRETS_NS = 'aura-mcp-secrets';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Normalize source_meta.runtime (func-env). Invalid/missing → nodejs. */
function normalizeRuntime(v) {
  if (typeof v === 'string' && RUNTIMES.has(v)) return v;
  return DEFAULT_RUNTIME;
}

/** 1-depth section merge; user/overlay wins. Source/overlay objects are not mutated. */
function mergeConfigs(sourceCfg, userCfg) {
  const base = isPlainObject(sourceCfg) ? { ...sourceCfg } : {};
  if (!isPlainObject(userCfg) || Object.keys(userCfg).length === 0) {
    return base;
  }
  const out = { ...base };
  for (const [key, userVal] of Object.entries(userCfg)) {
    const srcVal = out[key];
    if (isPlainObject(srcVal) && isPlainObject(userVal)) {
      out[key] = { ...srcVal, ...userVal };
    } else {
      out[key] = userVal;
    }
  }
  return out;
}

function validateResolveRequest(req) {
  if (!isPlainObject(req)) {
    return { ok: false, error: 'request_not_object' };
  }
  const { tenant_id, kind, name, version, overlay_id, principal } = req;
  if (typeof tenant_id !== 'string' || !tenant_id) {
    return { ok: false, error: 'tenant_id_required' };
  }
  if (!KINDS.has(kind)) {
    return { ok: false, error: 'kind_invalid' };
  }
  if (typeof name !== 'string' || !name) {
    return { ok: false, error: 'name_required' };
  }
  if (typeof version !== 'string' || !version) {
    return { ok: false, error: 'version_required' };
  }
  if (overlay_id !== undefined && overlay_id !== null && typeof overlay_id !== 'string') {
    return { ok: false, error: 'overlay_id_invalid' };
  }
  if (!isPlainObject(principal) || typeof principal.id !== 'string' || !principal.id) {
    return { ok: false, error: 'principal_id_required' };
  }
  if (typeof principal.tenant_id !== 'string' || !principal.tenant_id) {
    return { ok: false, error: 'principal_tenant_required' };
  }
  if (principal.tenant_id !== tenant_id) {
    return { ok: false, error: 'tenant_mismatch' };
  }
  return { ok: true };
}

function publicSource(source) {
  return {
    id: source.id,
    tenant_id: source.tenant_id,
    kind: source.kind,
    name: source.name,
    version: source.version,
    entrypoint: source.entrypoint ?? null,
    function: source.function ?? null,
    bundle_uri: source.bundle_uri,
    checksum: source.checksum,
    sig_uri: source.sig_uri ?? null,
    config: source.config && typeof source.config === 'object' ? source.config : {},
    runtime: normalizeRuntime(source.runtime),
    status: source.status,
    ephemeral: source.ephemeral === true || source.ephemeral === 't',
    created_at: source.created_at,
  };
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    tenant_id: user.tenant_id,
    source_meta_id: user.source_meta_id,
    principal_id: user.principal_id,
    visibility: user.visibility || 'private',
    owner_principal: user.owner_principal ?? null,
    group_id: user.group_id ?? null,
    updated_at: user.updated_at,
  };
}

function userSecretsNamespace() {
  const v = process.env.AURA_USER_SECRETS_NAMESPACE;
  return v && v.trim() ? v.trim() : DEFAULT_USER_SECRETS_NS;
}

/**
 * Split user_meta_items rows into `{ cfg, secret_refs }`
 * (Rust lib::overlay_items_from_rows parity · testdata/resolve-overlay-items.cases.json).
 */
function overlayItemsFromRows(rows, namespace) {
  const ns = namespace && namespace.trim() ? namespace.trim() : userSecretsNamespace();
  const cfg = {};
  const secret_refs = {};
  for (const row of rows || []) {
    const key = row && typeof row.key === 'string' && row.key ? row.key : null;
    if (!key) continue;
    if (typeof row.user_secret_id === 'string' && row.user_secret_id) {
      const k8s = typeof row.k8s_name === 'string' && row.k8s_name ? row.k8s_name : 'aus-missing';
      secret_refs[key] = `k8s:secret/${ns}/${k8s}#value`;
    } else if (typeof row.secret_ref === 'string' && row.secret_ref) {
      secret_refs[key] = row.secret_ref;
    } else if (row.value !== undefined && row.value !== null) {
      cfg[key] = row.value;
    }
  }
  return { cfg, secret_refs };
}

function buildResolveResponse({ source, user, items, error, namespace } = {}) {
  if (error) {
    return {
      type: 'control.resolve.error',
      error,
    };
  }
  if (!source || source.status !== 'active') {
    return {
      type: 'control.resolve.error',
      error: 'source_not_active',
    };
  }
  const src = publicSource(source);
  const usr = publicUser(user);
  const overrides = usr ? overlayItemsFromRows(items || [], namespace) : { cfg: {}, secret_refs: {} };
  const baseSecretRefs = isPlainObject(source.secret_refs) ? source.secret_refs : null;
  const overSecretKeys = Object.keys(overrides.secret_refs);
  const secret_refs =
    baseSecretRefs === null && overSecretKeys.length === 0
      ? null
      : { ...(baseSecretRefs || {}), ...overrides.secret_refs };

  return {
    type: 'control.resolve.done',
    source: src,
    user: usr,
    cfg: mergeConfigs(src.config, overrides.cfg),
    runtime: src.runtime,
    function: src.function,
    inputs: Array.isArray(source.inputs) ? source.inputs : null,
    secret_refs,
  };
}

module.exports = {
  RUNTIMES,
  DEFAULT_RUNTIME,
  normalizeRuntime,
  mergeConfigs,
  validateResolveRequest,
  buildResolveResponse,
  overlayItemsFromRows,
  userSecretsNamespace,
};
