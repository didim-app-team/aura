'use strict';

/**
 * Admin secrets SoR adapter — K8s Secret names/keys only (no value readback).
 * Contract: deploy/docs/secrets-k8s-ref.md
 */

const SECRET_NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const SECRET_KEY_RE = /^[-._a-zA-Z0-9]+$/;
const MANAGED_LABEL = 'aura.secret/managed';
const PART_OF_LABEL = 'app.kubernetes.io/part-of';

function toSecretsRef(name, namespace) {
  if (namespace && namespace !== 'default') return `k8s:secret/${namespace}/${name}`;
  return `k8s:secret/${name}`;
}

function labelsMatch(labels, want) {
  if (!want) return true;
  const have = labels || {};
  return Object.entries(want).every(([k, v]) => have[k] === v);
}

function labelSelector(want) {
  return [`${MANAGED_LABEL}=true`]
    .concat(Object.entries(want || {}).map(([k, v]) => `${k}=${v}`))
    .join(',');
}

function assertSecretName(name) {
  const n = String(name || '').trim();
  if (!n || n.length > 253 || !SECRET_NAME_RE.test(n)) {
    const err = new Error('invalid_secret_name');
    err.code = 'INVALID_SECRET_NAME';
    throw err;
  }
  return n;
}

function assertSecretKey(key) {
  const k = String(key || '');
  if (!k || k.length > 253 || !SECRET_KEY_RE.test(k)) {
    const err = new Error('invalid_secret_key');
    err.code = 'INVALID_SECRET_KEY';
    throw err;
  }
  return k;
}

/**
 * @param {{ name: string, keys: string[] }} row
 */
function publicItem(row, namespace) {
  return {
    name: row.name,
    keys: [...row.keys].sort(),
    secrets_ref: toSecretsRef(row.name, namespace),
  };
}

/**
 * In-memory store for selftests / local without K8s.
 * @param {Record<string, Record<string, string>>} [seed]
 */
function createMemorySecretsStore(seed = {}, opts = {}) {
  const namespace = opts.namespace || 'default';
  /** @type {Map<string, Record<string, string>>} */
  const map = new Map();
  /** @type {Map<string, Record<string, string>>} */
  const labelMap = new Map();
  for (const [name, data] of Object.entries(seed)) {
    map.set(assertSecretName(name), { ...data });
  }

  return {
    namespace,
    /** @param {{ labels?: Record<string,string> }} [filter] */
    async list(filter) {
      return [...map.entries()]
        .filter(([name]) => labelsMatch(labelMap.get(name), filter && filter.labels))
        .map(([name, data]) => publicItem({ name, keys: Object.keys(data) }, namespace))
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    /** Names/keys/labels only — never values. */
    async meta(name) {
      const n = assertSecretName(name);
      if (!map.has(n)) return null;
      return { name: n, keys: Object.keys(map.get(n)).sort(), labels: { ...(labelMap.get(n) || {}) } };
    },

    async remove(name) {
      const n = assertSecretName(name);
      map.delete(n);
      labelMap.delete(n);
    },

    /** Selftest helper only (values never leave the K8s store). */
    _peek(name) {
      return map.get(name) ? { ...map.get(name) } : null;
    },

    /**
     * Write-only upsert. Blank values keep existing keys when merge=true (default).
     * @param {{ name: string, data: Record<string, string|null|undefined>, merge?: boolean }} body
     */
    async upsert(body) {
      const name = assertSecretName(body && body.name);
      const merge = body.merge !== false;
      const incoming = (body && body.data) || {};
      if (typeof incoming !== 'object' || Array.isArray(incoming)) {
        const err = new Error('data_required');
        err.code = 'DATA_REQUIRED';
        throw err;
      }
      const prev = map.get(name) || {};
      /** @type {Record<string, string>} */
      const next = merge ? { ...prev } : {};
      let wrote = 0;
      for (const [rawKey, rawVal] of Object.entries(incoming)) {
        const key = assertSecretKey(rawKey);
        if (rawVal == null) {
          delete next[key];
          continue;
        }
        const val = String(rawVal);
        if (merge && val === '' && Object.prototype.hasOwnProperty.call(prev, key)) {
          next[key] = prev[key];
          continue;
        }
        if (val === '') {
          const err = new Error('value_required');
          err.code = 'VALUE_REQUIRED';
          throw err;
        }
        next[key] = val;
        wrote += 1;
      }
      if (!merge && wrote === 0 && Object.keys(next).length === 0) {
        const err = new Error('data_required');
        err.code = 'DATA_REQUIRED';
        throw err;
      }
      if (Object.keys(next).length === 0) {
        const err = new Error('data_required');
        err.code = 'DATA_REQUIRED';
        throw err;
      }
      map.set(name, next);
      if (body.labels) labelMap.set(name, { ...(labelMap.get(name) || {}), ...body.labels });
      return publicItem({ name, keys: Object.keys(next) }, namespace);
    },
  };
}

/**
 * In-cluster K8s Secrets (namespace default). Values never returned from list/upsert.
 * @param {{ namespace?: string, requestImpl?: Function, tokenPath?: string, caPath?: string, host?: string }} [opts]
 */
function createK8sSecretsStore(opts = {}) {
  const namespace = opts.namespace || process.env.AURA_SECRETS_NAMESPACE || 'default';
  const tokenPath =
    opts.tokenPath ||
    '/var/run/secrets/kubernetes.io/serviceaccount/token';
  const caPath =
    opts.caPath || '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt';
  const host =
    opts.host ||
    process.env.AURA_K8S_API ||
    `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT_HTTPS || process.env.KUBERNETES_SERVICE_PORT || '443'}`;

  const requestImpl =
    opts.requestImpl ||
    function defaultRequest(method, url, headers, body) {
      const https = require('https');
      const fs = require('fs');
      let ca;
      try {
        ca = fs.readFileSync(caPath);
      } catch {
        ca = undefined;
      }
      const u = new URL(url);
      const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
      return new Promise((resolve, reject) => {
        const req = https.request(
          {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || 443,
            path: `${u.pathname}${u.search}`,
            method,
            headers: {
              ...headers,
              ...(payload ? { 'content-length': String(payload.length) } : {}),
            },
            ca,
            rejectUnauthorized: !!ca,
          },
          (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              resolve({
                status: res.statusCode || 0,
                text: Buffer.concat(chunks).toString('utf8'),
              });
            });
          }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      });
    };

  async function k8s(method, path, body) {
    const fs = require('fs');
    let token;
    try {
      token = fs.readFileSync(tokenPath, 'utf8').trim();
    } catch (err) {
      const e = new Error('secrets_store_unavailable');
      e.code = 'SECRETS_STORE_UNAVAILABLE';
      e.cause = err;
      throw e;
    }
    const res = await requestImpl(
      method,
      `${host}${path}`,
      {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body
    );
    let json = {};
    try {
      json = res.text ? JSON.parse(res.text) : {};
    } catch {
      json = { raw: res.text };
    }
    if (res.status < 200 || res.status >= 300) {
      const err = new Error(
        (json && (json.message || json.reason)) || `k8s_${res.status}`
      );
      err.code = res.status === 404 ? 'SECRET_NOT_FOUND' : 'K8S_ERROR';
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  return {
    namespace,
    /** @param {{ labels?: Record<string,string> }} [filter] */
    async list(filter) {
      const qs = new URLSearchParams({
        labelSelector: labelSelector(filter && filter.labels),
      });
      const json = await k8s(
        'GET',
        `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets?${qs}`
      );
      const items = Array.isArray(json.items) ? json.items : [];
      return items
        .map((item) => {
          const name = item.metadata && item.metadata.name;
          if (!name) return null;
          const data = item.data || {};
          return publicItem({ name, keys: Object.keys(data) }, namespace);
        })
        .filter(Boolean)
        .sort((a, b) => a.name.localeCompare(b.name));
    },

    /** Names/keys/labels only — never values. */
    async meta(name) {
      const n = assertSecretName(name);
      try {
        const json = await k8s(
          'GET',
          `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(n)}`
        );
        return {
          name: n,
          keys: Object.keys(json.data || {}).sort(),
          labels: { ...((json.metadata && json.metadata.labels) || {}) },
        };
      } catch (err) {
        if (err.code === 'SECRET_NOT_FOUND') return null;
        throw err;
      }
    },

    async remove(name) {
      const n = assertSecretName(name);
      try {
        await k8s(
          'DELETE',
          `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(n)}`
        );
      } catch (err) {
        if (err.code !== 'SECRET_NOT_FOUND') throw err;
      }
    },

    async upsert(body) {
      const name = assertSecretName(body && body.name);
      const merge = body.merge !== false;
      const incoming = (body && body.data) || {};
      if (typeof incoming !== 'object' || Array.isArray(incoming)) {
        const err = new Error('data_required');
        err.code = 'DATA_REQUIRED';
        throw err;
      }

      let existing = null;
      try {
        existing = await k8s(
          'GET',
          `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}`
        );
      } catch (err) {
        if (err.code !== 'SECRET_NOT_FOUND') throw err;
      }

      /** @type {Record<string, string>} */
      const prevDecoded = {};
      if (existing && existing.data) {
        for (const [k, b64] of Object.entries(existing.data)) {
          prevDecoded[k] = Buffer.from(String(b64), 'base64').toString('utf8');
        }
      }

      /** @type {Record<string, string>} */
      const next = merge ? { ...prevDecoded } : {};
      for (const [rawKey, rawVal] of Object.entries(incoming)) {
        const key = assertSecretKey(rawKey);
        if (rawVal == null) {
          delete next[key];
          continue;
        }
        const val = String(rawVal);
        if (merge && val === '' && Object.prototype.hasOwnProperty.call(prevDecoded, key)) {
          next[key] = prevDecoded[key];
          continue;
        }
        if (val === '') {
          const err = new Error('value_required');
          err.code = 'VALUE_REQUIRED';
          throw err;
        }
        next[key] = val;
      }
      if (Object.keys(next).length === 0) {
        const err = new Error('data_required');
        err.code = 'DATA_REQUIRED';
        throw err;
      }

      /** @type {Record<string, string>} */
      const dataB64 = {};
      for (const [k, v] of Object.entries(next)) {
        dataB64[k] = Buffer.from(v, 'utf8').toString('base64');
      }

      const metadata = {
        name,
        namespace,
        labels: {
          ...(existing && existing.metadata && existing.metadata.labels
            ? existing.metadata.labels
            : {}),
          ...(body.labels || {}),
          [MANAGED_LABEL]: 'true',
          [PART_OF_LABEL]: 'aura',
        },
      };

      if (existing) {
        await k8s(
          'PUT',
          `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}`,
          {
            apiVersion: 'v1',
            kind: 'Secret',
            metadata: {
              ...metadata,
              resourceVersion: existing.metadata.resourceVersion,
            },
            type: existing.type || 'Opaque',
            data: dataB64,
          }
        );
      } else {
        await k8s(
          'POST',
          `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets`,
          {
            apiVersion: 'v1',
            kind: 'Secret',
            metadata,
            type: 'Opaque',
            data: dataB64,
          }
        );
      }
      return publicItem({ name, keys: Object.keys(next) }, namespace);
    },
  };
}

/** Bundle input secrets (shared + personal) — ns aura-mcp-secrets. */
function createInputSecretsStoreFromEnv() {
  const namespace = process.env.AURA_USER_SECRETS_NAMESPACE || 'aura-mcp-secrets';
  if (process.env.AURA_SECRETS_STORE === 'memory') {
    return createMemorySecretsStore({}, { namespace });
  }
  if (process.env.KUBERNETES_SERVICE_HOST || process.env.AURA_SECRETS_STORE === 'k8s') {
    return createK8sSecretsStore({ namespace });
  }
  return createMemorySecretsStore({}, { namespace });
}

function createSecretsStoreFromEnv() {
  if (process.env.AURA_SECRETS_STORE === 'memory') {
    return createMemorySecretsStore();
  }
  if (
    process.env.KUBERNETES_SERVICE_HOST ||
    process.env.AURA_SECRETS_STORE === 'k8s'
  ) {
    return createK8sSecretsStore();
  }
  return createMemorySecretsStore({
    'aura-naver-search': {
      client_id: 'REPLACE_ME_NAVER_CLIENT_ID',
      client_secret: 'REPLACE_ME_NAVER_CLIENT_SECRET',
    },
  });
}

module.exports = {
  SECRET_NAME_RE,
  MANAGED_LABEL,
  PART_OF_LABEL,
  toSecretsRef,
  assertSecretName,
  assertSecretKey,
  createMemorySecretsStore,
  createK8sSecretsStore,
  createInputSecretsStoreFromEnv,
  createSecretsStoreFromEnv,
};
