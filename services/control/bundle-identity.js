'use strict';

/**
 * Bundle identity at registration — deploy/docs/bundle-identity.md §2.
 *
 * `(tenant_id, kind, name)` is one bundle's version lineage:
 *   - agent: only the lineage owner (`config.owner_principal_id`, null = tenant) adds versions → 409 name_taken
 *   - mcp:   owned by the tenant (no owner check)
 * Input items are not compared across versions: user bindings are keyed by `source_meta.id`
 * (bundle-inputs-user-secrets.md §2), so a value never crosses into another version's definition.
 */

function parseJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return fallback;
    }
  }
  return v;
}

function ownerOf(config) {
  const c = parseJson(config, {}) || {};
  const o = c.owner_principal_id;
  return o == null || o === '' ? null : String(o);
}

/**
 * @param {{ kind: string, owner: string|null, prior: {config:any}[] }} args
 *   prior = every existing row with the same (tenant, kind, name), any status/ephemeral.
 * @returns {null | { status: number, body: object }}
 */
function checkBundleIdentity({ kind, owner, prior }) {
  const rows = Array.isArray(prior) ? prior : [];
  if (rows.length === 0 || kind !== 'agent') return null;
  const want = owner == null || owner === '' ? null : String(owner);
  if (rows.some((r) => ownerOf(r.config) !== want)) {
    return { status: 409, body: { error: 'name_taken' } };
  }
  return null;
}

module.exports = { checkBundleIdentity };
