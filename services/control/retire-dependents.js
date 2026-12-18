'use strict';

/**
 * Retire dependency check — deploy/docs/bundle-identity.md §6.
 *
 * Agents pin other bundles by exact version (ARCHITECTURE §1 #19):
 *   - MCP:   cfg.tools[]      `{ server, version, name? }`
 *   - agent: cfg.sub_agents[] `{ name, version }`
 * Retiring a pinned version breaks those agents at run time (`source_not_active` ·
 * `sub_agent_not_active`), so retire answers 409 `source_in_use` while an active,
 * non-ephemeral agent pins it. Legacy bare-name tools carry no pin and never block.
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

function refsFor(config, kind) {
  const c = parseJson(config, {}) || {};
  const list = kind === 'mcp' ? c.tools : kind === 'agent' ? c.sub_agents : null;
  if (!Array.isArray(list)) return [];
  const key = kind === 'mcp' ? 'server' : 'name';
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    const name = r[key];
    const version = r.version;
    if (typeof name === 'string' && name && version != null && String(version) !== '') {
      out.push({ name, version: String(version) });
    }
  }
  return out;
}

/** Does this agent `config` pin `target` = `{ kind, name, version }`? */
function dependsOn(config, target) {
  if (!target) return false;
  const want = String(target.version);
  return refsFor(config, target.kind).some((r) => r.name === target.name && r.version === want);
}

function isTrue(v) {
  return v === true || v === 't' || v === 'true';
}

/**
 * @param {{ target: {kind:string,name:string,version:string}, agents: object[]|null, selfId?: string }} args
 *   agents = candidate `kind=agent` rows (id, tenant_id?, name, version, config, status?, ephemeral?).
 * @returns {{ id, tenant_id, name, version, display_name }[]}
 */
function findRetireDependents({ target, agents, selfId }) {
  const rows = Array.isArray(agents) ? agents : [];
  const out = [];
  for (const a of rows) {
    if (!a || (selfId && String(a.id) === String(selfId))) continue;
    if (a.status != null && a.status !== 'active') continue;
    if (isTrue(a.ephemeral)) continue;
    if (!dependsOn(a.config, target)) continue;
    const cfg = parseJson(a.config, {}) || {};
    out.push({
      id: a.id,
      tenant_id: a.tenant_id ?? null,
      name: a.name,
      version: String(a.version),
      display_name: typeof cfg.display_name === 'string' && cfg.display_name ? cfg.display_name : null,
    });
  }
  return out;
}

/** @returns {null | { status: 409, body: { error: 'source_in_use', dependents } }} */
function retireBlocked({ dependents, force }) {
  if (!Array.isArray(dependents) || dependents.length === 0 || force === true) return null;
  return { status: 409, body: { error: 'source_in_use', dependents } };
}

module.exports = { dependsOn, findRetireDependents, retireBlocked };
