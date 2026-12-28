'use strict';

/**
 * Chat attachment upload (chat-attachments.md).
 * The browser sends bytes to control-admin. The server encrypts with Transit, Puts ciphertext,
 * and records `content_ref.enc`. Browser plaintext PUT and client AES are rejected.
 */

const crypto = require('crypto');
const { putRefObject } = require('../object-store/get-object');
const { ALG, userKid, transitFromEnv } = require('../transit/transit');
const { withTenantTx } = require('./tenant-tx');

const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

function readUpload(body) {
  const name = body && body.name != null ? String(body.name).trim() : '';
  const contentType =
    body && body.content_type != null
      ? String(body.content_type).trim()
      : body && body.contentType != null
        ? String(body.contentType).trim()
        : '';
  const sizeBytes = Number(
    body && (body.size_bytes != null ? body.size_bytes : body.size)
  );
  return { name, contentType, sizeBytes };
}

function validateMeta({ name, contentType, sizeBytes }) {
  if (!name) return { status: 400, body: { error: 'name_required' } };
  if (!contentType || !ALLOWED_MIME.has(contentType)) {
    return { status: 400, body: { error: 'mime_denied' } };
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { status: 400, body: { error: 'size_invalid' } };
  }
  if (sizeBytes > MAX_ATTACHMENT_BYTES) {
    return { status: 400, body: { error: 'too_large' } };
  }
  return null;
}

/** Old presign handed the browser a plaintext PUT URL. That path is closed. */
async function presignAttachment() {
  return { status: 410, body: { error: 'plaintext_upload_forbidden' } };
}

/**
 * @param {{ putRefObject?: Function }} [objectStore]
 * @param {{ encrypt: Function }} transit
 * @param {{ query: Function }} client
 */
async function uploadAttachment(objectStore, transit, client, tenantId, principalId, body) {
  const principal = principalId != null ? String(principalId).trim() : '';
  if (!principal) return { status: 400, body: { error: 'principal_id_required' } };
  const meta = readUpload(body);
  const bad = validateMeta(meta);
  if (bad) return bad;

  const rawB64 = body && (body.content_base64 || body.contentBase64);
  if (typeof rawB64 !== 'string' || !rawB64) {
    return { status: 400, body: { error: 'content_required' } };
  }
  let plaintext;
  try {
    plaintext = Buffer.from(rawB64, 'base64');
  } catch {
    return { status: 400, body: { error: 'content_required' } };
  }
  if (!plaintext.length) return { status: 400, body: { error: 'size_invalid' } };
  if (plaintext.length > MAX_ATTACHMENT_BYTES) {
    return { status: 400, body: { error: 'too_large' } };
  }
  if (plaintext.length !== Math.floor(meta.sizeBytes)) {
    return { status: 400, body: { error: 'size_invalid' } };
  }

  const encrypter = transit && typeof transit.encrypt === 'function' ? transit : transitFromEnv();
  if (!encrypter) return { status: 501, body: { error: 'transit_unconfigured' } };

  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const contentId = crypto.randomUUID();
  const key = `tenants/${tenantId}/refs/${yyyy}/${mm}/${contentId}`;
  const content_uri = `s3://aura-content/${key}`;
  const kid = userKid(tenantId, principal, 1);

  let ciphertext;
  try {
    ciphertext = await encrypter.encrypt(kid, plaintext);
  } catch (err) {
    const code = (err && (err.code || err.message)) || 'transit_encrypt_failed';
    if (code === 'transit_unconfigured') return { status: 501, body: { error: code } };
    return { status: 502, body: { error: 'transit_encrypt_failed' } };
  }

  await withTenantTx(client, tenantId, (c) =>
    c.query(
      `INSERT INTO control_attachments (tenant_id, object_key, principal_id)
       VALUES ($1::uuid, $2, $3)`,
      [tenantId, key, principal]
    )
  );

  const store = objectStore || {};
  const put = typeof store.putRefObject === 'function' ? store.putRefObject : putRefObject;
  try {
    await put({
      content_uri,
      tenant_id: tenantId,
      body: ciphertext,
      content_type: 'application/octet-stream',
    });
  } catch (err) {
    const code = err && err.message;
    if (code === 'object_store_unconfigured') {
      return { status: 501, body: { error: 'object_store_unconfigured' } };
    }
    if (code === 'content_ref_uri_tenant_mismatch') {
      return { status: 400, body: { error: code } };
    }
    throw err;
  }

  const content_ref = {
    name: meta.name,
    scheme: 's3',
    bucket: 'aura-content',
    key,
    size_bytes: ciphertext.length,
    content_type: meta.contentType,
    enc: { alg: ALG, kid },
  };

  return {
    status: 200,
    body: { content_ref, content_uri },
  };
}

module.exports = {
  presignAttachment,
  uploadAttachment,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  ALLOWED_MIME,
};
