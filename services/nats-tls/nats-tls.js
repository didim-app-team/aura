'use strict';

/**
 * NATS client connection: TLS from env (ARCHITECTURE §9.2 · deploy/docs/nats-mtls-secrets.md) and what
 * happens while NATS is away (services/nats-tls/DESIGN.md).
 */
const VARS = {
  caFile: 'NATS_TLS_CA_FILE',
  certFile: 'NATS_TLS_CERT_FILE',
  keyFile: 'NATS_TLS_KEY_FILE',
};

function natsTlsOptions(env = process.env) {
  const tls = {};
  const missing = [];
  for (const [opt, name] of Object.entries(VARS)) {
    if (env[name]) tls[opt] = env[name];
    else missing.push(name);
  }
  // null, not undefined: nats.js otherwise starts TLS by itself when the server offers both, and
  // fails on our private CA.
  if (missing.length === 3) return { tls: null };
  // Never fall back to plaintext on a half-finished setup.
  if (missing.length) throw new Error(`nats_tls_incomplete:${missing.join(',')}`);
  return { tls };
}

/** One attempt to connect, and how long a caller waits for a lost connection to come back. */
const WAIT_MS = 5000;

/** For `connect({ servers, ...natsOptions() })`. nats.js gives up after 10 attempts (20s) by default. */
function natsOptions(env) {
  return { maxReconnectAttempts: -1, timeout: WAIT_MS, ...natsTlsOptions(env) };
}

/**
 * `await ready()` before a publish or request. A short outage is waited out; once it has lasted `waitMs`
 * every call fails at once with `nats_unavailable`. So nothing is handed to a connection that is down,
 * where it would be lost or, worse, sent long after its caller gave up.
 */
function whenConnected(nc, waitMs = WAIT_MS) {
  let downSince = null;
  if (nc.status) {
    (async () => {
      for await (const { type } of nc.status()) {
        if (type === 'disconnect') downSince = downSince || Date.now();
        else if (type === 'reconnect') downSince = null;
      }
    })().catch(() => {});
  }
  const closed = () => Boolean(nc.isClosed && nc.isClosed());
  return async function ready() {
    while (downSince !== null && !closed() && Date.now() - downSince < waitMs) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (downSince !== null || closed()) {
      throw Object.assign(new Error('nats_unavailable'), { code: 'nats_unavailable', status: 503 });
    }
  };
}

/**
 * One shared connection. `open` returns the connection or `{ nc }`; it runs again after a failed attempt
 * and after the connection was closed for good.
 */
function keepOpen(open) {
  let kept = null;
  return () => {
    if (!kept) {
      const attempt = Promise.resolve().then(open);
      const forget = () => {
        if (kept === attempt) kept = null;
      };
      kept = attempt;
      attempt.then((o) => {
        const nc = o.nc || o;
        if (nc.closed) nc.closed().then(forget, forget);
      }, forget);
    }
    return kept;
  };
}

module.exports = { natsTlsOptions, natsOptions, whenConnected, keepOpen };
