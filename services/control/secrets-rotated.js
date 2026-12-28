'use strict';

/**
 * Publish aura.events.control.secrets.rotated after svc-control secret writes.
 * Payload is ref/id only — never secret values (ARCHITECTURE §9.2).
 */

const crypto = require('crypto');

const ROTATED_SUBJECT = 'aura.events.control.secrets.rotated';
const VALUE_KEYS = [
  'value',
  'data',
  'secrets',
  'token',
  'password',
  'api_key',
  'authorization',
  'client_secret',
];

function payloadHasSecretValue(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return VALUE_KEYS.some((k) => payload[k] != null);
}

function uuidv7() {
  const b = crypto.randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * @param {{ tenant_id?: string, secrets_ref?: string, key?: string }} fields
 */
function buildRotatedEvent(fields = {}) {
  if (payloadHasSecretValue(fields)) {
    const err = new Error('secrets_rotated_value_forbidden');
    err.code = 'secrets_rotated_value_forbidden';
    throw err;
  }
  const payload = {};
  if (fields.secrets_ref) payload.secrets_ref = String(fields.secrets_ref);
  if (fields.key) payload.key = String(fields.key);
  if (fields.tenant_id) payload.tenant_id = String(fields.tenant_id);
  return {
    id: uuidv7(),
    type: ROTATED_SUBJECT,
    tenant_id: fields.tenant_id ? String(fields.tenant_id) : null,
    occurred_at: new Date().toISOString(),
    payload,
    content_ref: null,
  };
}

async function emitSecretsRotated(publish, fields) {
  if (typeof publish !== 'function') return;
  try {
    await publish(buildRotatedEvent(fields));
  } catch (err) {
    // Write already committed; TTL ≤ 60s is the backstop.
    // eslint-disable-next-line no-console
    console.warn('secrets.rotated publish failed:', String((err && err.message) || err));
  }
}

module.exports = {
  ROTATED_SUBJECT,
  payloadHasSecretValue,
  buildRotatedEvent,
  emitSecretsRotated,
};
