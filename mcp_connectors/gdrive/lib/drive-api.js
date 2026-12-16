'use strict';

const { readJson } = require('./google-auth');

const BASE = 'https://www.googleapis.com';
const API = `${BASE}/drive/v3`;
const UPLOAD = `${BASE}/upload/drive/v3`;

/**
 * Thin Drive v3 client: 호출당 인가된 요청 하나. 응답 형식은 as(json|text|bytes)로 고른다.
 * @param {() => Promise<{ ok: boolean, token?: string }>} accessToken
 * @param {typeof fetch} fetchImpl
 */
function createDriveClient(accessToken, fetchImpl) {
  async function request(method, url, { query, body, headers: extra, as = 'json' } = {}) {
    const tok = await accessToken();
    if (!tok.ok) return tok;
    const u = new URL(url);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    const headers = { authorization: `Bearer ${tok.token}`, ...(extra || {}) };
    if (as === 'json') headers.accept = 'application/json';
    let res;
    try {
      res = await fetchImpl(u, { method, headers, body });
    } catch {
      return { ok: false, error: 'upstream_error', status: 0, reason: 'network_error' };
    }
    if (!res.ok) {
      const json = await readJson(res);
      const msg = json && json.error && typeof json.error.message === 'string' ? json.error.message : undefined;
      return { ok: false, error: 'upstream_error', status: res.status, message: msg };
    }
    try {
      if (as === 'text') return { ok: true, data: await res.text() };
      if (as === 'bytes') return { ok: true, data: Buffer.from(await res.arrayBuffer()) };
    } catch {
      return { ok: false, error: 'upstream_error', status: res.status, reason: 'body_read_failed' };
    }
    return { ok: true, data: (await readJson(res)) || {} };
  }

  const fileUrl = (id) => `${API}/files/${encodeURIComponent(id)}`;

  return {
    listFiles(query) {
      return request('GET', `${API}/files`, { query });
    },
    getFile(fileId, fields) {
      return request('GET', fileUrl(fileId), { query: { fields, supportsAllDrives: true } });
    },
    exportFile(fileId, mimeType, as) {
      return request('GET', `${fileUrl(fileId)}/export`, { query: { mimeType }, as });
    },
    /** @param {number|undefined} maxBytes 주면 Range: bytes=0-(maxBytes-1) */
    downloadFile(fileId, maxBytes) {
      const headers = maxBytes ? { range: `bytes=0-${maxBytes - 1}` } : undefined;
      return request('GET', fileUrl(fileId), {
        query: { alt: 'media', supportsAllDrives: true },
        headers,
        as: 'bytes',
      });
    },
    createMetadataOnly(meta, fields) {
      return request('POST', `${API}/files`, {
        query: { fields, supportsAllDrives: true },
        headers: { 'content-type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(meta),
      });
    },
    /** multipart/related 업로드 (메타데이터 + 본문 · 5MB 이하용) */
    createMultipart(meta, mediaMime, content, fields) {
      const boundary = `aura-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
      const body =
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
        `--${boundary}\r\nContent-Type: ${mediaMime}\r\n\r\n${content}\r\n` +
        `--${boundary}--\r\n`;
      return request('POST', `${UPLOAD}/files`, {
        query: { uploadType: 'multipart', fields, supportsAllDrives: true },
        headers: { 'content-type': `multipart/related; boundary=${boundary}` },
        body,
      });
    },
    about(fields) {
      return request('GET', `${API}/about`, { query: { fields } });
    },
  };
}

function num(v) {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function person(p) {
  return p ? { name: p.displayName, email: p.emailAddress } : undefined;
}

/** 목록용 compact view */
function fileView(f) {
  const x = f || {};
  return {
    id: x.id,
    name: x.name,
    mime_type: x.mimeType,
    size: num(x.size),
    modified_time: x.modifiedTime,
    link: x.webViewLink,
  };
}

/** 상세용 view (gdrive_get_file_info 기본 fields) */
function fileDetailView(f) {
  const x = f || {};
  return {
    ...fileView(x),
    created_time: x.createdTime,
    description: x.description,
    parents: x.parents,
    owners: Array.isArray(x.owners) ? x.owners.map(person) : undefined,
    last_modifying_user: person(x.lastModifyingUser),
    shared: x.shared,
    starred: x.starred,
    trashed: x.trashed,
    thumbnail_link: x.thumbnailLink,
  };
}

module.exports = { createDriveClient, fileView, fileDetailView, num };
