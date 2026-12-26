'use strict';

/**
 * Phoenix REST for Admin Evaluations. Auth: PHOENIX_API_KEY or admin login cookie.
 */

function phoenixBase() {
  return (process.env.PHOENIX_ENDPOINT || 'http://aura-phoenix.aura.svc.cluster.local:6006').replace(/\/$/, '');
}

async function phoenixHeaders() {
  const key = (process.env.PHOENIX_API_KEY || '').trim();
  if (key) return { authorization: `Bearer ${key}` };
  const password = (process.env.PHOENIX_ADMIN_PASSWORD || '').trim();
  if (!password) return {};
  const res = await fetch(`${phoenixBase()}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@localhost', password }),
  });
  if (!res.ok) throw new Error('phoenix_login_failed');
  const cookie = res.headers.get('set-cookie') || '';
  return cookie ? { cookie: cookie.split(',').map((p) => p.split(';')[0].trim()).join('; ') } : {};
}

async function phoenixJson(method, path, body) {
  const headers = { ...(await phoenixHeaders()), 'content-type': 'application/json' };
  const res = await fetch(`${phoenixBase()}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`phoenix_${res.status}`);
  return res.json();
}

function createPhoenixClient() {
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
