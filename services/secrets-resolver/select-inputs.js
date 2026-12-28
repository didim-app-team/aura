'use strict';

/**
 * Bundle input value selection for mcp_invoke (deploy/docs/bundle-inputs-user-secrets.md §4.2).
 * user binding (user_editable only) → admin value; secrets read from K8s just before factory().
 * Python parity: select_inputs.py · shared cases: testdata/select-inputs.cases.json.
 */

const DNS = '[a-z0-9]([-a-z0-9]*[a-z0-9])?';
const KEY = '[-._a-zA-Z0-9]+';
const REF_RE = new RegExp(`^k8s:secret/(?:(${DNS})/)?(${DNS})(?:#(${KEY}))?$`);

function allowedNamespaces() {
  const raw = process.env.AURA_INPUT_SECRETS_NAMESPACES || 'aura-mcp-secrets';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function fail(code, inputs) {
  const err = new Error(code);
  err.code = code;
  err.status = 422;
  if (inputs) err.inputs = inputs;
  return err;
}

/**
 * k8s:secret/<name>[#key]       → ns default · Fission mount (legacy)
 * k8s:secret/<ns>/<name>[#key]  → ns allowlist · K8s API
 */
function parseSecretRef(ref) {
  if (typeof ref !== 'string') return null;
  const m = REF_RE.exec(ref.trim());
  if (!m) return null;
  const namespace = m[1] || 'default';
  const mount = !m[1];
  if (!mount && !allowedNamespaces().has(namespace)) return null;
  return { namespace, name: m[3], key: m[5] || null, mount };
}

function defaultRequest(caPath) {
  return function request(method, url, headers) {
    const https = require('https');
    const fs = require('fs');
    let ca;
    try {
      ca = fs.readFileSync(caPath);
    } catch (_) {
      ca = undefined;
    }
    const u = new URL(url);
    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          protocol: u.protocol,
          hostname: u.hostname,
          port: u.port || 443,
          path: `${u.pathname}${u.search}`,
          method,
          headers,
          ca,
          rejectUnauthorized: !!ca,
          timeout: 5000,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') })
          );
        }
      );
      req.on('timeout', () => req.destroy(new Error('k8s_timeout')));
      req.on('error', reject);
      req.end();
    });
  };
}

const READER_TOKEN_SECRET = 'aura-mcp-input-reader-token';
const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

/**
 * Token dir for the input-secret reader. Fission runtime containers get no SA token, so the
 * Functions mount the dedicated reader SA's token Secret (`spec.secrets`) — §3.3.
 * Order: AURA_INPUT_SECRETS_TOKEN_DIR → <mountRoot>/default/aura-mcp-input-reader-token → SA dir.
 */
function defaultTokenDir(env = process.env, exists = (p) => require('fs').existsSync(p)) {
  if (env.AURA_INPUT_SECRETS_TOKEN_DIR) return env.AURA_INPUT_SECRETS_TOKEN_DIR;
  const mounted = `${env.AURA_SECRETS_MOUNT_ROOT || '/secrets'}/default/${READER_TOKEN_SECRET}`;
  return exists(`${mounted}/token`) ? mounted : SA_DIR;
}

/**
 * In-cluster Secret reader (GET only) with a short TTL cache (§9.2 · ≤ 60s).
 */
function createK8sSecretReader(opts = {}) {
  const dir = opts.tokenPath && opts.caPath ? null : defaultTokenDir();
  const tokenPath = opts.tokenPath || `${dir}/token`;
  const caPath = opts.caPath || `${dir}/ca.crt`;
  const host =
    opts.host ||
    process.env.AURA_K8S_API ||
    `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT_HTTPS || process.env.KUBERNETES_SERVICE_PORT || '443'}`;
  const ttlMs = Math.min(opts.ttlMs == null ? 60000 : opts.ttlMs, 60000);
  const now = opts.now || Date.now;
  const requestImpl = opts.requestImpl || defaultRequest(caPath);
  const cache = new Map();

  function token() {
    if (opts.token) return opts.token;
    try {
      return require('fs').readFileSync(tokenPath, 'utf8').trim();
    } catch (_) {
      throw fail('secrets_unresolved');
    }
  }

  async function read(namespace, name) {
    const key = `${namespace}/${name}`;
    const hit = cache.get(key);
    if (hit && hit.expires > now()) return { ...hit.data };
    let res;
    try {
      res = await requestImpl(
        'GET',
        `${host}/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(name)}`,
        { authorization: `Bearer ${token()}`, accept: 'application/json' }
      );
    } catch (_) {
      throw fail('secrets_unresolved');
    }
    if (!res || res.status !== 200) throw fail('secrets_unresolved');
    let body;
    try {
      body = JSON.parse(res.text);
    } catch (_) {
      throw fail('secrets_unresolved');
    }
    const data = {};
    for (const [k, v] of Object.entries((body && body.data) || {})) {
      data[k] = Buffer.from(String(v), 'base64').toString('utf8').trim();
    }
    const labels = (body && body.metadata && body.metadata.labels) || {};
    cache.set(key, {
      data,
      tenantId: labels['aura.secret/tenant'] || null,
      expires: now() + ttlMs,
    });
    return { ...data };
  }

  return {
    read,
    invalidate(ref) {
      if (!ref) return cache.clear();
      const p = parseSecretRef(ref);
      if (p) cache.delete(`${p.namespace}/${p.name}`);
    },
    invalidateTenant(tenantId) {
      if (!tenantId) return cache.clear();
      for (const [k, v] of cache) {
        if (v.tenantId === tenantId) cache.delete(k);
      }
    },
  };
}

const ROTATED_VALUE_KEYS = [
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
  return ROTATED_VALUE_KEYS.some((k) => payload[k] != null);
}

function rotatedPayload(event) {
  let obj = event;
  if (typeof obj === 'string' || (typeof Buffer !== 'undefined' && Buffer.isBuffer(obj))) {
    try {
      obj = JSON.parse(String(obj));
    } catch (_) {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object') return {};
  if (obj.payload && typeof obj.payload === 'object') return obj.payload;
  return obj;
}

/**
 * L0 nats-mtls-secrets.md: secrets_ref/key → one entry; tenant_id → tenant label; else all.
 * Secret values in the payload fail closed (invalidateAll) and are never stored.
 */
function applySecretsRotated(event, reader) {
  const r = reader || sharedReader();
  const payload = rotatedPayload(event);
  if (payloadHasSecretValue(payload) || payloadHasSecretValue(event)) {
    r.invalidate();
    return;
  }
  if (payload.secrets_ref) {
    r.invalidate(String(payload.secrets_ref));
    return;
  }
  if (payload.key) {
    r.invalidate();
    return;
  }
  const tenantId = payload.tenant_id || (event && event.tenant_id) || null;
  if (tenantId) {
    if (typeof r.invalidateTenant === 'function') r.invalidateTenant(String(tenantId));
    else r.invalidate();
    return;
  }
  r.invalidate();
}

function loadMountResolver() {
  const path = require('path');
  const fs = require('fs');
  for (const p of [path.join(__dirname, 'resolve-secrets.js')]) {
    if (fs.existsSync(p)) return require(p).resolveSecrets;
  }
  return null;
}

let defaultReader = null;
function sharedReader() {
  if (!defaultReader) defaultReader = createK8sSecretReader();
  return defaultReader;
}

async function readRef(ref, deps) {
  const parsed = parseSecretRef(ref);
  if (!parsed) throw fail('secrets_ref_unsupported');
  let data;
  if (parsed.mount) {
    const resolveMount = deps.resolveMount || loadMountResolver();
    if (typeof resolveMount !== 'function') throw fail('secrets_unresolved');
    data = resolveMount(`k8s:secret/${parsed.name}`, {
      mountRoot: deps.mountRoot || process.env.AURA_SECRETS_MOUNT_ROOT || '/secrets',
    });
  } else {
    data = await (deps.reader || sharedReader()).read(parsed.namespace, parsed.name);
  }
  if (!parsed.key) return data;
  const v = data && data[parsed.key];
  if (v == null || v === '') throw fail('secrets_unresolved');
  return v;
}

function present(v) {
  return v !== undefined && v !== null && v !== '';
}

function isPersonalRef(ref) {
  const parsed = parseSecretRef(ref);
  return Boolean(parsed && !parsed.mount && parsed.name && parsed.name.startsWith('aus-'));
}

/**
 * @param {{ inputs: Array<object>, cfg?: object, secretRefs?: object }} args
 * @param {{ reader?: { read(ns, name): Promise<object> }, resolveMount?: Function, mountRoot?: string }} [deps]
 * @returns {Promise<{ cfg: object, secrets: object|null }>}
 */
async function selectInputs(args, deps = {}) {
  const inputs = args && args.inputs;
  if (!Array.isArray(inputs)) throw new Error('inputs_required_for_select');
  const cfg = { ...((args && args.cfg) || {}) };
  const secretRefs = (args && args.secretRefs) || {};
  const secrets = {};
  const missing = [];

  for (const item of inputs) {
    if (item.secret) {
      let value = null;
      const ref = secretRefs[item.name];
      if (ref) {
        try {
          value = await readRef(ref, deps);
        } catch (err) {
          const code =
            err.code === 'secrets_ref_unsupported'
              ? 'secrets_ref_unsupported'
              : isPersonalRef(ref)
                ? 'secrets_personal_unresolved'
                : 'secrets_unresolved';
          throw fail(code, [item.name]);
        }
      }
      if (present(value)) secrets[item.name] = value;
      else if (item.required) missing.push(item.name);
    } else {
      if (item.required && !present(cfg[item.name])) missing.push(item.name);
    }
  }

  if (missing.length) throw fail('inputs_required', missing);
  return { cfg, secrets: Object.keys(secrets).length ? secrets : null };
}

module.exports = {
  defaultTokenDir,
  parseSecretRef,
  createK8sSecretReader,
  selectInputs,
  sharedReader,
  applySecretsRotated,
  payloadHasSecretValue,
};
