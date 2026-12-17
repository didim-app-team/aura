'use strict';

/**
 * Bundle identity at registration — deploy/docs/bundle-identity.md §2.
 *
 * `(tenant_id, kind, name)` is one bundle's version lineage:
 *   - agent: only the lineage owner (`config.owner_principal_id`, null = tenant) adds versions → 409 name_taken
 *   - mcp:   owned by the tenant (no owner check)
 *   - every kind: an input item name keeps its `type` / `secret` across ALL past versions
 *     (bindings outlive versions) → 400 input_contract_changed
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

function contractOf(item) {
  return { type: item.type || 'string', secret: item.secret === true };
}

/**
 * @param {{ kind: string, owner: string|null, inputs: object[]|null, prior: {config:any, inputs:any}[] }} args
 *   prior = every existing row with the same (tenant, kind, name), any status/ephemeral.
 * @returns {null | { status: number, body: object }}
 */
function checkBundleIdentity({ kind, owner, inputs, prior }) {
  const rows = Array.isArray(prior) ? prior : [];
  if (rows.length === 0) return null;

  if (kind === 'agent') {
    const want = owner == null || owner === '' ? null : String(owner);
    if (rows.some((r) => ownerOf(r.config) !== want)) {
      return { status: 409, body: { error: 'name_taken' } };
    }
  }

  if (!Array.isArray(inputs) || inputs.length === 0) return null;
  const seen = new Map(); // item name → [contract, ...] from past versions
  for (const r of rows) {
    const past = parseJson(r.inputs, null);
    if (!Array.isArray(past)) continue;
    for (const it of past) {
      if (!it || typeof it.name !== 'string') continue;
      if (!seen.has(it.name)) seen.set(it.name, []);
      seen.get(it.name).push(contractOf(it));
    }
  }
  const changed = [];
  for (const it of inputs) {
    const was = seen.get(it.name);
    if (!was) continue;
    const now = contractOf(it);
    if (was.some((c) => c.type !== now.type || c.secret !== now.secret)) changed.push(it.name);
  }
  if (changed.length) {
    return { status: 400, body: { error: 'input_contract_changed', inputs: changed } };
  }
  return null;
}

module.exports = { checkBundleIdentity };
