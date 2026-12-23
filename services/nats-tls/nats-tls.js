'use strict';

/**
 * NATS client TLS from env (ARCHITECTURE §9.2 · deploy/docs/nats-mtls-secrets.md).
 * Spread the result into `connect({ servers, ...natsTlsOptions() })`.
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

module.exports = { natsTlsOptions };
