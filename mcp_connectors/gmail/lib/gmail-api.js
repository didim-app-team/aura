'use strict';

const { readJson } = require('./google-auth');

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

/**
 * Thin Gmail v1 client: one authorized JSON request per call.
 * Query values may be arrays (repeated params, e.g. metadataHeaders).
 * @param {() => Promise<{ ok: boolean, token?: string }>} accessToken
 * @param {typeof fetch} fetchImpl
 */
function createGmailClient(accessToken, fetchImpl) {
  async function request(method, path, { query, body } = {}) {
    const tok = await accessToken();
    if (!tok.ok) return tok;
    const url = new URL(`${API}${path}`);
    for (const [k, v] of Object.entries(query || {})) {
      for (const one of Array.isArray(v) ? v : [v]) {
        if (one !== undefined && one !== null && one !== '') url.searchParams.append(k, String(one));
      }
    }
    const headers = { authorization: `Bearer ${tok.token}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: 'upstream_error', status: 0, reason: 'network_error' };
    }
    const json = await readJson(res);
    if (!res.ok) {
      const msg = json && json.error && typeof json.error.message === 'string' ? json.error.message : undefined;
      return { ok: false, error: 'upstream_error', status: res.status, message: msg };
    }
    return { ok: true, data: json || {} };
  }

  return {
    listMessages(query) {
      return request('GET', '/messages', { query });
    },
    getMessage(id, query) {
      return request('GET', `/messages/${encodeURIComponent(id)}`, { query });
    },
    createDraft(raw, threadId) {
      const message = threadId ? { raw, threadId } : { raw };
      return request('POST', '/drafts', { body: { message } });
    },
    sendMessage(raw, threadId) {
      return request('POST', '/messages/send', { body: threadId ? { raw, threadId } : { raw } });
    },
    getProfile() {
      return request('GET', '/profile');
    },
  };
}

module.exports = { createGmailClient };
