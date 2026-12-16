'use strict';

/**
 * Google OAuth2 refresh-token → access-token exchange (no googleapis dependency).
 * Tokens stay in this closure; nothing here is logged or echoed in errors.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const EARLY_REFRESH_MS = 60_000;

/**
 * @param {{ client_id: string, client_secret: string, refresh_token: string }} creds
 * @param {typeof fetch} fetchImpl
 */
function createTokenSource(creds, fetchImpl) {
  let cached = null; // { token, expiresAt }

  return async function accessToken() {
    if (cached && Date.now() < cached.expiresAt - EARLY_REFRESH_MS) {
      return { ok: true, token: cached.token };
    }
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      refresh_token: creds.refresh_token,
    }).toString();
    let res;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
    } catch (err) {
      return { ok: false, error: 'google_auth_failed', reason: 'network_error' };
    }
    const json = await readJson(res);
    if (!res.ok || !json || typeof json.access_token !== 'string') {
      return {
        ok: false,
        error: 'google_auth_failed',
        status: res.status,
        reason: (json && typeof json.error === 'string' && json.error) || 'token_exchange_failed',
      };
    }
    const ttl = Number(json.expires_in) > 0 ? Number(json.expires_in) * 1000 : 3_600_000;
    cached = { token: json.access_token, expiresAt: Date.now() + ttl };
    return { ok: true, token: cached.token };
  };
}

async function readJson(res) {
  if (!res || typeof res.json !== 'function') return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

module.exports = { createTokenSource, readJson };
