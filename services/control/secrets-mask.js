'use strict';

/** Same rule as crates/aura-otel `mask_secrets`: values under these keys never leave the process. */
const MASK = '***';
const SENSITIVE_KEY =
  /^(secrets?|password|passwd|token|api[_-]?key|authorization|credential|private[_-]?key|client[_-]?secret)$/i;

/** @returns a copy with sensitive values replaced by MASK, at any depth */
function maskSecrets(value) {
  if (Array.isArray(value)) return value.map(maskSecrets);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, SENSITIVE_KEY.test(k) ? MASK : maskSecrets(v)]),
  );
}

module.exports = { MASK, maskSecrets };
