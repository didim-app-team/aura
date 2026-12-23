'use strict';

/**
 * Tool approval policies (deploy/docs/hitl-approval.md §3): composition (Rust tool_policies.rs parity ·
 * testdata/tool-policies.cases.json) and the ops CRUD behind /v1/tool-policies.
 */

const { withTenantTx } = require('./tenant-tx');
const { platformTenantIdFromEnv } = require('./acl-enforce');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ['auto', 'required', 'deny'];
const RISKS = ['low', 'medium', 'high', 'critical'];

const SELECT_TOOL_POLICIES_SQL = `SELECT version, tool, mode, risk, timeout_s, approver
           FROM control_tool_policies
          WHERE tenant_id = $1::uuid
            AND server = $2
            AND (version IS NULL OR version = $3)`;

const COLS = `id::text AS id, tenant_id::text AS tenant_id, server, version, tool, mode, risk, timeout_s,
              approver, reason, updated_by, updated_at`;

/** A value outside the list ranks strictest. */
function rank(list, v) {
  const i = list.indexOf(v);
  return i < 0 ? list.length - 1 : i;
}

/** Inside one tenant: the tool's own row beats `*`, then the exact version beats "every version". */
function pick(rows, tool) {
  const score = (r) => (r.tool === tool ? 2 : 0) + (r.version != null ? 1 : 0);
  return rows
    .filter((r) => r.tool === tool || r.tool === '*')
    .reduce((best, r) => (!best || score(r) > score(best) ? r : best), null);
}

function strictest(rows) {
  const mode = Math.max(...rows.map((r) => rank(MODES, r.mode)));
  const risk = Math.max(...rows.map((r) => rank(RISKS, r.risk)));
  const timeouts = rows.filter((r) => rank(MODES, r.mode) === mode).map((r) => Number(r.timeout_s) || 60);
  return { mode: MODES[mode], risk: RISKS[risk], timeout_s: Math.min(...timeouts), approver: 'self' };
}

/** Per-tool effective policy: the strictest of the caller tenant and the platform. */
function composeToolPolicies(tenantRows, platformRows) {
  const tools = {};
  for (const name of new Set([...tenantRows, ...platformRows].map((r) => r.tool))) {
    tools[name] = strictest([pick(tenantRows, name), pick(platformRows, name)].filter(Boolean));
  }
  return { status: 'ok', default: { mode: 'auto' }, tools };
}

/** Effective policies of one server version for the caller tenant. Throws when they cannot be read. */
async function loadToolPolicies(client, tenantId, server, version) {
  const read = (t) =>
    withTenantTx(client, t, async (c) => (await c.query(SELECT_TOOL_POLICIES_SQL, [t, server, version])).rows || []);
  const tenant = await read(tenantId);
  const platform = platformTenantIdFromEnv() === tenantId ? [] : await read(platformTenantIdFromEnv());
  return composeToolPolicies(tenant, platform);
}

const bad = (error, status = 400) => ({ status, body: { error } });
const trimmed = (v) => (v == null ? '' : String(v).trim());

/** Tenant rows plus the platform's (read-only), and what they add up to when `version` is given. */
async function listToolPolicies(client, tenantId, query) {
  const server = trimmed(query.server) || null;
  const version = trimmed(query.version) || null;
  const read = (t) =>
    withTenantTx(client, t, async (c) => {
      const r = await c.query(
        `SELECT ${COLS} FROM control_tool_policies
          WHERE tenant_id = $1::uuid AND ($2::text IS NULL OR server = $2)
          ORDER BY server, tool, version NULLS FIRST`,
        [t, server]
      );
      return r.rows || [];
    });
  const own = await read(tenantId);
  const isPlatform = platformTenantIdFromEnv() === tenantId;
  const platform = isPlatform ? [] : await read(platformTenantIdFromEnv());
  const body = {
    items: [
      ...own.map((r) => ({ ...r, scope: isPlatform ? 'platform' : 'tenant', editable: true })),
      ...platform.map((r) => ({ ...r, scope: 'platform', editable: false })),
    ],
  };
  if (server) {
    const applies = (r) => r.version == null || r.version === version;
    body.effective = composeToolPolicies(own.filter(applies), platform.filter(applies));
  }
  return { status: 200, body };
}

/** Effective modes only, for the Chat builder's badges. */
async function effectiveToolPolicies(client, tenantId, query) {
  const server = trimmed(query.server);
  const version = trimmed(query.version);
  if (!server) return bad('server_required');
  if (!version) return bad('version_required');
  return { status: 200, body: { effective: await loadToolPolicies(client, tenantId, server, version) } };
}

async function audit(c, tenantId, actor, action, id, reason, detail) {
  await c.query(
    `INSERT INTO control_audit (tenant_id, actor, action, resource_type, resource_id, reason, detail)
     VALUES ($1::uuid, $2, $3, 'control_tool_policies', $4, $5, $6::jsonb)`,
    [tenantId, actor, action, id, reason, JSON.stringify(detail)]
  );
}

const policyDetail = ({ server, version, tool, mode, risk, timeout_s }) => ({
  server,
  version: version ?? null,
  tool,
  mode,
  risk,
  timeout_s,
});

async function putToolPolicy(client, tenantId, actor, body) {
  const server = trimmed(body.server);
  const version = trimmed(body.version) || null;
  const tool = trimmed(body.tool);
  const { mode, risk = 'medium', timeout_s: timeout = 60 } = body;
  if (!server) return bad('server_required');
  if (!tool) return bad('tool_required');
  if (!MODES.includes(mode)) return bad('mode_invalid');
  if (!RISKS.includes(risk)) return bad('risk_invalid');
  if (!Number.isInteger(timeout) || timeout < 10 || timeout > 600) return bad('timeout_invalid');
  if (body.approver != null && body.approver !== 'self') return bad('approver_invalid');
  const reason = trimmed(body.reason) || null;
  const row = await withTenantTx(client, tenantId, async (c) => {
    const r = await c.query(
      `INSERT INTO control_tool_policies (tenant_id, server, version, tool, mode, risk, timeout_s, reason, updated_by)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (tenant_id, server, COALESCE(version, ''), tool) DO UPDATE
         SET mode = EXCLUDED.mode, risk = EXCLUDED.risk, timeout_s = EXCLUDED.timeout_s,
             reason = EXCLUDED.reason, updated_by = EXCLUDED.updated_by, updated_at = now()
       RETURNING ${COLS}`,
      [tenantId, server, version, tool, mode, risk, timeout, reason, actor]
    );
    await audit(c, tenantId, actor, 'tool_policy.put', r.rows[0].id, reason, policyDetail(r.rows[0]));
    return r.rows[0];
  });
  return { status: 200, body: { policy: row } };
}

async function deleteToolPolicy(client, tenantId, actor, id, reasonRaw) {
  if (!UUID_RE.test(id)) return bad('policy_id_invalid');
  const reason = trimmed(reasonRaw);
  if (!reason) return bad('reason_required');
  // The tenant filter also keeps a tenant from deleting a platform row it can see in the list.
  const gone = await withTenantTx(client, tenantId, async (c) => {
    const r = await c.query(
      `DELETE FROM control_tool_policies WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING ${COLS}`,
      [tenantId, id]
    );
    if (!r.rows[0]) return null;
    await audit(c, tenantId, actor, 'tool_policy.delete', id, reason, policyDetail(r.rows[0]));
    return r.rows[0];
  });
  return gone ? { status: 200, body: { ok: true } } : bad('policy_not_found', 404);
}

/**
 * `tools/list` of one MCP version, so an admin can pick tools by name. `annotations` are the bundle
 * author's own claims: shown as hints, never used to decide anything (§3.2).
 */
async function listMcpTools(client, mcpToolRpc, tenantId, principalId, query) {
  const server = trimmed(query.server);
  const version = trimmed(query.version);
  if (!server) return bad('server_required');
  if (!version) return bad('version_required');
  if (!mcpToolRpc) return bad('mcp_tool_rpc_unavailable', 503);
  const find = (t) =>
    withTenantTx(client, t, async (c) => {
      const r = await c.query(
        `SELECT runtime, function FROM source_meta
          WHERE tenant_id = $1::uuid AND kind = 'mcp' AND name = $2 AND version = $3 AND status = 'active' LIMIT 1`,
        [t, server, version]
      );
      return r.rows && r.rows[0];
    });
  const source = (await find(tenantId)) || (await find(platformTenantIdFromEnv()));
  if (!source) return bad('source_not_found', 404);
  let out;
  try {
    out = await mcpToolRpc({
      action: 'list',
      server,
      version,
      runtime: source.runtime || 'nodejs',
      ...(source.function ? { function: source.function } : {}),
      principal: { id: principalId || 'ops', tenant_id: tenantId },
    });
  } catch (err) {
    return { status: 502, body: { error: 'mcp_tools_list_failed', detail: String((err && err.message) || err) } };
  }
  if (!out || out.ok === false || !Array.isArray(out.tools)) {
    return { status: 502, body: { error: 'mcp_tools_list_failed', detail: (out && out.error) || null } };
  }
  const tools = out.tools
    .filter((t) => t && typeof t.name === 'string')
    .map(({ name, description, annotations }) => ({
      name,
      description: typeof description === 'string' ? description : null,
      annotations: annotations && typeof annotations === 'object' ? annotations : null,
    }));
  return { status: 200, body: { tools } };
}

module.exports = {
  listMcpTools,
  composeToolPolicies,
  loadToolPolicies,
  listToolPolicies,
  effectiveToolPolicies,
  putToolPolicy,
  deleteToolPolicy,
};
