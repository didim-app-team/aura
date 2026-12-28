'use strict';

/**
 * Phoenix REST for Admin Evaluations. Auth: PHOENIX_API_KEY or admin login cookie.
 */

function phoenixBase() {
  return (process.env.PHOENIX_ENDPOINT || 'http://aura-phoenix.aura.svc.cluster.local:6006').replace(/\/$/, '');
}

async function login(password) {
  const res = await fetch(`${phoenixBase()}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@localhost', password }),
  });
  if (!res.ok) throw new Error(`phoenix_login_failed_${res.status}`);
  return { cookie: res.headers.getSetCookie().map((c) => c.split(';')[0].trim()).join('; ') };
}

function createPhoenixClient() {
  // Phoenix limits logins (429), so every request shares one until Phoenix answers 401.
  let session = null;

  function authHeaders() {
    const key = (process.env.PHOENIX_API_KEY || '').trim();
    if (key) return { authorization: `Bearer ${key}` };
    const password = (process.env.PHOENIX_ADMIN_PASSWORD || '').trim();
    if (!password) return {};
    if (!session) {
      const started = login(password);
      session = started;
      started.catch(() => {
        if (session === started) session = null;
      });
    }
    return session;
  }

  async function phoenixJson(method, path, body, retried = false) {
    const used = authHeaders();
    const res = await fetch(`${phoenixBase()}${path}`, {
      method,
      headers: { ...(await used), 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried && session) {
      if (session === used) session = null;
      return phoenixJson(method, path, body, true);
    }
    if (!res.ok) throw new Error(`phoenix_${res.status}`);
    return res.json();
  }

  return {
    async listDatasets() {
      const out = await phoenixJson('GET', '/v1/datasets?limit=100');
      return out.data || [];
    },
    async listExperiments(datasetId) {
      const out = await phoenixJson('GET', `/v1/datasets/${encodeURIComponent(datasetId)}/experiments?limit=50`);
      return out.data || [];
    },
    async createExperiment(datasetId, body) {
      const out = await phoenixJson('POST', `/v1/datasets/${encodeURIComponent(datasetId)}/experiments`, body);
      return out.data;
    },
    async getExperiment(id) {
      const out = await phoenixJson('GET', `/v1/experiments/${encodeURIComponent(id)}`);
      return out.data;
    },
  };
}

module.exports = { createPhoenixClient };
