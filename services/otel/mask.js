'use strict';

/**
 * Key-based secret masking (parity: crates/aura-otel mask_secrets · services/otel/python).
 */

const MASK = '***';

const SENSITIVE_KEY =
  /^(secrets?|password|passwd|token|api[_-]?key|authorization|credential|private[_-]?key|client[_-]?secret)$/i;

/**
 * Deep-clone with sensitive keys replaced by MASK.
 * @param {unknown} value
 * @returns {unknown}
 */
function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? MASK : maskSecrets(v);
    }
    return out;
  }
  return value;
}

function maskSecretsForLog(value) {
  return JSON.stringify(maskSecrets(value));
}

module.exports = { MASK, maskSecrets, maskSecretsForLog };
