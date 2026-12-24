'use strict';

/**
 * Live entry for aura-control-admin Deployment.
 * Activate GetObject uses services/object-store (no Pod bundle cache).
 * Phase 2 quota: NATS RR aura.rpc.gateway.quota (optional if NATS down → 501).
 */

const {
  getObject,
  presignPut,
  presignPutRef,
} = require('../object-store/get-object');

const { Pool } = require('pg');
const { createAdminServer } = require('./admin-server');
const {
  createSecretsStoreFromEnv,
  createInputSecretsStoreFromEnv,
} = require('./secrets-store');
const { createQuotaRpc, createMcpToolRpc } = require('./quota-rpc');
const { runHitlAudit } = require('./hitl-audit');
const { verifyHmacPrincipal } = require('./principal-hmac');

function buildPool(max = 10) {
  const password =
    process.env.PGPASSWORD ||
    process.env.AURA_DATABASE_PASSWORD ||
    process.env.password;
  const host =
    process.env.AURA_DATABASE_HOST || 'aura-pg-pooler.aura.svc.cluster.local';
  const port = Number(process.env.AURA_DATABASE_PORT || 5432);
  const database = process.env.AURA_DATABASE_NAME || 'aura';
  const user = process.env.AURA_DATABASE_USER || 'aura';
  if (!password) {
    throw new Error('AURA_DATABASE_PASSWORD required');
  }
  const pool = new Pool({
    host,
    port,
    database,
    user,
    password,
    max,
    idleTimeoutMillis: 10_000,
    // Opening a connection or waiting for a free one. Without it requests hang when all are busy.
    connectionTimeoutMillis: 10_000,
  });
  // An idle connection closed by the server is replaced on the next use; unhandled it ends the process.
  pool.on('error', (err) => {
    // eslint-disable-next-line no-console
    console.error('aura-control-admin: idle database connection lost:', String((err && err.message) || err));
  });
  return pool;
}

function buildObjectStore() {
  return {
    async getObject(uri, opts) {
      return getObject(uri, { tenantId: opts && opts.tenantId });
    },
    async presignPut({ bundle_uri, tenant_id }) {
      return presignPut({
        bundle_uri,
        tenant_id,
      });
    },
    presignPutRef(opts) {
      return presignPutRef(opts);
    },
  };
}

function buildAuthenticate() {
  const expected = process.env.AURA_ADMIN_BEARER || '';
  const hmacSecret = process.env.AURA_HMAC_SECRET || '';
  return (token) => {
    if (!token || !String(token).trim()) {
      return { ok: false, error: 'unauthorized' };
    }
    const raw = String(token).startsWith('Bearer ')
      ? String(token).slice(7)
      : String(token);
    // Ops bearer (Admin UI / scripts) — full /v1 access.
    if (!expected) {
      return { ok: true, actor: 'ops', role: 'ops' };
    }
    if (raw === expected || token === `Bearer ${expected}`) {
      return { ok: true, actor: 'ops', role: 'ops' };
    }
    // Chat user HMAC JWT (aura-auth mint) — chat-safe paths only.
    if (hmacSecret) {
      const v = verifyHmacPrincipal(token, hmacSecret);
      if (v.ok) {
        return {
          ok: true,
          actor: v.principal_id,
          role: 'user',
          tenant_id: v.tenant_id,
          principal_id: v.principal_id,
        };
      }
    }
    return { ok: false, error: 'unauthorized' };
  };
}

async function connectNats() {
  const url = process.env.NATS_URL || '';
  if (!url.trim()) {
    return null;
  }
  try {
    const { connect } = require('nats');
    const { natsTlsOptions } = require('../nats-tls/nats-tls');
    const nc = await connect({ servers: url, ...natsTlsOptions() });
    // eslint-disable-next-line no-console
    console.log('aura-control-admin nats connected', url);
    return nc;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      'aura-control-admin nats connect failed — quota RPC unavailable:',
      String(err && err.message ? err.message : err)
    );
    return null;
  }
}

async function main() {
  const pool = buildPool();
  const port = Number(process.env.PORT || 8080);
  const nc = await connectNats();
  const quotaRpc = nc ? createQuotaRpc({ nc }) : null;
  const server = createAdminServer({
    client: pool,
    objectStore: buildObjectStore(),
    authenticate: buildAuthenticate(),
    secretsStore: createSecretsStoreFromEnv(),
    inputSecretsStore: createInputSecretsStoreFromEnv(),
    quotaRpc,
    mcpToolRpc: nc ? createMcpToolRpc({ nc }) : null,
  });
  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log('aura-control-admin listening on', port);
  });
  const natsUrl = (process.env.NATS_URL || '').trim();
  if (natsUrl) {
    // Own connection and pool: it must outlive a NATS restart and not take the API's connections.
    const { connect } = require('nats');
    const { natsTlsOptions } = require('../nats-tls/nats-tls');
    runHitlAudit({
      connect: async () =>
        connect({ servers: natsUrl, maxReconnectAttempts: -1, ...natsTlsOptions() }),
      pool: buildPool(1),
    });
  }
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main, buildPool, buildAuthenticate, connectNats };
