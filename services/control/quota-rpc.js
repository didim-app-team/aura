'use strict';

/**
 * Live Phase 2 quota: NATS Core RR → aura.rpc.gateway.quota (rpc-bridge → Gateway).
 * Injectable into createAdminHandlers as `quotaRpc`.
 */

const RPC_GATEWAY_QUOTA = 'aura.rpc.gateway.quota';

/**
 * @param {object} opts
 * @param {import('nats').NatsConnection} opts.nc
 * @param {number} [opts.timeoutMs]
 */
function createQuotaRpc(opts = {}) {
  const nc = opts.nc;
  if (!nc || typeof nc.request !== 'function') {
    throw new Error('nats_connection_required');
  }
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 5000;
  let sc;
  try {
    sc = require('nats').StringCodec();
  } catch {
    sc = {
      encode: (s) => Buffer.from(String(s)),
      decode: (b) => Buffer.from(b).toString('utf8'),
    };
  }

  return async function quotaRpc({ op, tenant_id }) {
    try {
      const msg = await nc.request(
        RPC_GATEWAY_QUOTA,
        sc.encode(JSON.stringify({ op, tenant_id })),
        { timeout: timeoutMs }
      );
      const raw = sc.decode(msg.data);
      const out = JSON.parse(raw || '{}');
      // Bridge may embed HTTP status on empty/error envelopes — surface as handler status.
      if (out && typeof out.status === 'number' && out.error && !out.tenant_id) {
        return { status: out.status >= 400 ? out.status : 503, body: out };
      }
      if (out && out.error && out.ok === false && !out.tenant_id && !out.reset) {
        return { status: 503, body: out };
      }
      return out;
    } catch (err) {
      return {
        status: 503,
        body: {
          error: 'quota_rpc_failed',
          detail: String(err && err.message ? err.message : err),
        },
      };
    }
  };
}

/** One `aura.rpc.mcp.tool` request (tools/list for the policy screen). Throws on transport failure. */
function createMcpToolRpc({ nc, timeoutMs = 15000 }) {
  return async function mcpToolRpc(payload) {
    const msg = await nc.request('aura.rpc.mcp.tool', Buffer.from(JSON.stringify(payload)), { timeout: timeoutMs });
    return JSON.parse(Buffer.from(msg.data).toString('utf8') || '{}');
  };
}

module.exports = {
  createMcpToolRpc,
  createQuotaRpc,
  RPC_GATEWAY_QUOTA,
};
