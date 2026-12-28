'use strict';

const crypto = require('crypto');

const BUNDLE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const EMPTY_PAYLOAD_HASH =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function fail(code, status) {
  const err = new Error(code);
  err.status = status;
  return err;
}

function sha256Prefixed(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

function assertAuraContentUri(uri, tenantId, kind) {
  const errCode =
    kind === 'refs' ? 'content_ref_uri_tenant_mismatch' : 'bundle_uri_tenant_mismatch';
  if (typeof uri !== 'string' || !uri.startsWith('s3://aura-content/')) {
    throw fail(errCode, 422);
  }
  if (uri.includes('?') || uri.includes('..')) {
    throw fail(errCode, 422);
  }
  if (typeof tenantId !== 'string' || !tenantId) {
    throw fail(errCode, 422);
  }
  const key = uri.slice('s3://aura-content/'.length);
  const needle = `/tenants/${tenantId}/${kind}/`;
  if (!('/' + key).includes(needle)) {
    throw fail(errCode, 422);
  }
  return key;
}

function assertBundleUri(uri, tenantId) {
  return assertAuraContentUri(uri, tenantId, 'bundles');
}

function assertRefsUri(uri, tenantId) {
  return assertAuraContentUri(uri, tenantId, 'refs');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function signingKey(secret, dateStamp, region) {
  const kDate = hmac('AWS4' + secret, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}

function encodeKey(key) {
  return key
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}

const FISSION_SECRET = '/secrets/default/aura-object-store-creds';
const FISSION_CONFIG = '/configs/default/aura-s3';

function readFileTrim(p) {
  try {
    // eslint-disable-next-line global-require
    return require('fs').readFileSync(p, 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function envOrFission(env, key, fissionPath) {
  const v = env && env[key];
  if (v) return String(v);
  return readFileTrim(fissionPath);
}

function creds(opts) {
  const env = (opts && opts.env) || process.env;
  return {
    endpoint:
      (opts && opts.endpoint) ||
      envOrFission(env, 'AURA_S3_ENDPOINT', `${FISSION_CONFIG}/AURA_S3_ENDPOINT`),
    region:
      (opts && opts.region) ||
      envOrFission(env, 'AURA_S3_REGION', `${FISSION_CONFIG}/AURA_S3_REGION`),
    accessKeyId:
      (opts && opts.accessKeyId) ||
      envOrFission(env, 'ACCESS_KEY_ID', `${FISSION_SECRET}/ACCESS_KEY_ID`),
    secretAccessKey:
      (opts && opts.secretAccessKey) ||
      envOrFission(env, 'ACCESS_SECRET_KEY', `${FISSION_SECRET}/ACCESS_SECRET_KEY`),
  };
}

function signRequest(method, url, cred, payloadHash, extraHeaders) {
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const host = url.host;
  const headers = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...(extraHeaders || {}),
  };
  const signedHeaderNames = Object.keys(headers)
    .map((k) => k.toLowerCase())
    .sort();
  const canonicalHeaders = signedHeaderNames
    .map((k) => `${k}:${String(headers[k]).trim()}\n`)
    .join('');
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalRequest = [
    method,
    url.pathname,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${cred.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonicalRequest, 'utf8').digest('hex'),
  ].join('\n');
  const signature = crypto
    .createHmac('sha256', signingKey(cred.secretAccessKey, dateStamp, cred.region))
    .update(stringToSign, 'utf8')
    .digest('hex');
  const out = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  for (const [k, v] of Object.entries(extraHeaders || {})) {
    out[k] = v;
  }
  return out;
}

function authorizeGet(url, cred) {
  return signRequest('GET', url, cred, EMPTY_PAYLOAD_HASH, null);
}

function authorizePut(url, cred, contentType, extra) {
  // Body is uploaded by the client after presign; UNSIGNED-PAYLOAD is required.
  return signRequest('PUT', url, cred, 'UNSIGNED-PAYLOAD', {
    'content-type': contentType || 'application/octet-stream',
    ...(extra || {}),
  });
}

function presignAuraPut(opts, uriField, assertFn, extraHeaders) {
  const o = opts || {};
  const tenantId = o.tenant_id || o.tenantId;
  const uri = o[uriField];
  const key = assertFn(uri, tenantId);
  const cred = creds(o);
  if (!cred.endpoint || !cred.region || !cred.accessKeyId || !cred.secretAccessKey) {
    throw fail('object_store_unconfigured', 500);
  }
  const base = String(cred.endpoint).replace(/\/$/, '');
  const url = new URL(`${base}/aura-content/${encodeKey(key)}`);
  const contentType = o.content_type || o.contentType || 'application/octet-stream';
  const out = {
    upload_url: url.toString(),
    [uriField]: uri,
    headers: authorizePut(url, cred, contentType, extraHeaders),
  };
  const path = browserUploadPath(url, o);
  if (path) out.upload_path = path;
  return out;
}

/**
 * Same-origin path for browsers (`AURA_S3_BROWSER_PATH_PREFIX`, e.g. `/s3`): the S3 endpoint is a
 * cluster-internal host the browser cannot reach, so the UI's nginx proxies `<prefix>/aura-content/…`
 * PUTs to it with `Host` = the signed host (SigV4 signs `host`). Unset → no `upload_path`.
 */
function browserUploadPath(url, o) {
  const env = o.env || process.env;
  const raw = o.browserPathPrefix != null ? o.browserPathPrefix : env.AURA_S3_BROWSER_PATH_PREFIX;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const prefix = `/${raw.trim().replace(/^\/+|\/+$/g, '')}`;
  return `${prefix}${url.pathname}`;
}

/**
 * Presign a path-style PUT against aura-content (Admin Bundles upload). The signed `if-none-match: *`
 * makes the store refuse (412) when the path already has a file, so the address cannot replace one.
 * @param {{ bundle_uri: string, tenant_id?: string, tenantId?: string, content_type?: string, endpoint?: string, region?: string, accessKeyId?: string, secretAccessKey?: string, env?: object }} opts
 */
function presignPut(opts) {
  const signed = presignAuraPut(opts, 'bundle_uri', assertBundleUri, { 'if-none-match': '*' });
  return {
    upload_url: signed.upload_url,
    ...(signed.upload_path ? { upload_path: signed.upload_path } : {}),
    bundle_uri: (opts || {}).bundle_uri,
    headers: signed.headers,
  };
}

/**
 * Presign PUT for chat/memory content_ref under tenants/.../refs/.
 * @param {{ content_uri: string, tenant_id?: string, tenantId?: string, content_type?: string, endpoint?: string, region?: string, accessKeyId?: string, secretAccessKey?: string, env?: object }} opts
 */
function presignPutRef(opts) {
  const signed = presignAuraPut(opts, 'content_uri', assertRefsUri);
  return {
    upload_url: signed.upload_url,
    ...(signed.upload_path ? { upload_path: signed.upload_path } : {}),
    content_uri: (opts || {}).content_uri,
    headers: signed.headers,
  };
}

async function readBody(res) {
  if (!res) return null;
  if (typeof res.arrayBuffer === 'function') {
    return Buffer.from(await res.arrayBuffer());
  }
  if (Buffer.isBuffer(res.body)) return res.body;
  if (typeof res.body === 'string') return Buffer.from(res.body);
  if (res.body && typeof res.body === 'object' && typeof res.body.length === 'number') {
    return Buffer.from(res.body);
  }
  return null;
}

/**
 * @param {string} uri
 * @param {{ tenantId: string, fetchImpl?: Function, endpoint?: string, region?: string, accessKeyId?: string, secretAccessKey?: string, env?: object }} [opts]
 */
async function getObject(uri, opts) {
  const o = opts || {};
  return fetchAuraKey(assertBundleUri(uri, o.tenantId), o, 'bundle_missing');
}

/**
 * Chat attachment bytes (`s3://aura-content/tenants/{tenantId}/refs/…`) — the caller's tenant only.
 * @param {string} uri
 * @param {{ tenantId: string, fetchImpl?: Function, env?: object }} [opts]
 */
async function getRefObject(uri, opts) {
  const o = opts || {};
  const key = assertRefsUri(uri, o.tenantId);
  if (!key.startsWith(`tenants/${o.tenantId}/refs/`)) {
    throw fail('content_ref_uri_tenant_mismatch', 422);
  }
  return fetchAuraKey(key, o, 'content_ref_missing');
}

/**
 * Server-side Put of a `refs/` object. Chat attachments are encrypted before this call.
 * @param {{ content_uri: string, tenant_id?: string, tenantId?: string, body: Buffer, content_type?: string, fetchImpl?: Function, env?: object }} opts
 */
async function putRefObject(opts) {
  const o = opts || {};
  const tenantId = o.tenant_id || o.tenantId;
  const key = assertRefsUri(o.content_uri, tenantId);
  const cred = creds(o);
  if (!cred.endpoint || !cred.region || !cred.accessKeyId || !cred.secretAccessKey) {
    throw fail('object_store_unconfigured', 500);
  }
  const fetchImpl = o.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') {
    throw fail('object_store_unconfigured', 500);
  }
  const body = Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body || []);
  const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
  const base = String(cred.endpoint).replace(/\/$/, '');
  const url = new URL(`${base}/aura-content/${encodeKey(key)}`);
  const headers = signRequest('PUT', url, cred, payloadHash, {
    'content-type': o.content_type || 'application/octet-stream',
  });
  let res;
  try {
    res = await fetchImpl(url.toString(), { method: 'PUT', headers, body });
  } catch (_) {
    throw fail('object_store_put_failed', 502);
  }
  const status = res && res.status != null ? Number(res.status) : 200;
  if (status >= 300) {
    throw fail('object_store_put_failed', 502);
  }
  return { key, size_bytes: body.length };
}

async function fetchAuraKey(key, o, missingCode) {
  const cred = creds(o);
  if (!cred.endpoint || !cred.region || !cred.accessKeyId || !cred.secretAccessKey) {
    throw fail('object_store_unconfigured', 500);
  }
  const fetchImpl = o.fetchImpl || global.fetch;
  if (typeof fetchImpl !== 'function') {
    throw fail('object_store_unconfigured', 500);
  }
  const base = String(cred.endpoint).replace(/\/$/, '');
  const url = new URL(`${base}/aura-content/${encodeKey(key)}`);
  const headers = authorizeGet(url, cred);
  let res;
  try {
    res = await fetchImpl(url.toString(), { method: 'GET', headers });
  } catch (_) {
    throw fail(missingCode, 422);
  }
  const status = res && res.status != null ? Number(res.status) : 200;
  if (status >= 300) {
    throw fail(missingCode, 422);
  }
  const body = await readBody(res);
  if (body == null) {
    throw fail(missingCode, 422);
  }
  return body;
}

module.exports = {
  BUNDLE_CACHE_MAX_BYTES,
  sha256Prefixed,
  assertBundleUri,
  assertRefsUri,
  getObject,
  getRefObject,
  putRefObject,
  authorizePut,
  presignPut,
  presignPutRef,
};
