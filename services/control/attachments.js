'use strict';

/**
 * Chat attachment presign (chat-attachments.md).
 * Validates MIME/size then SigV4 PUT under tenants/.../refs/.
 */

const crypto = require('crypto');
const { presignPutRef } = require('../object-store/get-object');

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

/**
 * @param {{ presignPutRef?: Function }} [objectStore]
 * @param {string} tenantId
 * @param {object} body
 */
function presignAttachment(objectStore, tenantId, body) {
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

  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const contentId = crypto.randomUUID();
  const key = `tenants/${tenantId}/refs/${yyyy}/${mm}/${contentId}`;
  const content_uri = `s3://aura-content/${key}`;

  const store = objectStore || {};
  const sign =
    typeof store.presignPutRef === 'function' ? store.presignPutRef : presignPutRef;

  let signed;
  try {
    signed = sign({
      content_uri,
      tenant_id: tenantId,
      content_type: contentType,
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
    name,
    scheme: 's3',
    bucket: 'aura-content',
    key,
    size_bytes: Math.floor(sizeBytes),
    content_type: contentType,
  };

  return {
    status: 200,
    body: {
      upload_url: signed.upload_url,
      ...(signed.upload_path ? { upload_path: signed.upload_path } : {}),
      headers: signed.headers || {},
      content_ref,
      content_uri,
    },
  };
}

module.exports = {
  presignAttachment,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  ALLOWED_MIME,
};
