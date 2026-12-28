'use strict';

/**
 * OpenBao Transit for hot content_ref bodies (ARCHITECTURE §9.3).
 * L0 kid keeps colons; Transit key names cannot, so ':' is stored as '.'.
 * User keys are their own Transit keys — never derived from the tenant key.
 */

const ALG = 'AES-256-GCM';

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function userKid(tenantId, userId, n = 1) {
  return `tenant:${tenantId}:user:${userId}:v${n}`;
}

function tenantKid(tenantId, n = 1) {
  return `tenant:${tenantId}:v${n}`;
}

function transitName(kid) {
  if (typeof kid !== 'string' || !kid || kid.includes('/')) throw fail('kid_invalid');
  const name = kid.replace(/:/g, '.');
  if (!/^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(name)) throw fail('kid_invalid');
  return name;
}

function parseKid(kid) {
  const parts = String(kid || '').split(':');
  if (parts.length === 3 && parts[0] === 'tenant' && /^v[1-9][0-9]*$/.test(parts[2]) && parts[1]) {
    return { tenantId: parts[1], userId: null, version: Number(parts[2].slice(1)) };
  }
  if (
    parts.length === 5 &&
    parts[0] === 'tenant' &&
    parts[2] === 'user' &&
    /^v[1-9][0-9]*$/.test(parts[4]) &&
    parts[1] &&
    parts[3]
  ) {
    return { tenantId: parts[1], userId: parts[3], version: Number(parts[4].slice(1)) };
  }
  throw fail('kid_invalid');
}

function namesForErase(tenantId, userId, listed) {
  const tenantPrefix = `tenant.${tenantId}.`;
  const userPrefix = userId ? `tenant.${tenantId}.user.${userId}.` : null;
  return (listed || []).filter((name) =>
    userPrefix ? name.startsWith(userPrefix) : name.startsWith(tenantPrefix)
  );
}

function createMockTransit() {
  const keys = new Set();
  const destroyed = new Set();
  function keyOf(kid) {
    const name = transitName(kid);
    parseKid(kid);
    if (destroyed.has(name)) throw fail('key_destroyed');
    keys.add(name);
    return name;
  }
  return {
    async encrypt(kid, plaintext) {
      const name = keyOf(kid);
      return Buffer.concat([Buffer.from(`mock:v1:${name}:`), Buffer.from(plaintext)]);
    },
    async decrypt(kid, ciphertext) {
      const name = keyOf(kid);
      const buf = Buffer.from(ciphertext);
      const prefix = Buffer.from(`mock:v1:${name}:`);
      if (buf.length < prefix.length || !buf.subarray(0, prefix.length).equals(prefix)) {
        throw fail('decrypt_failed');
      }
      return buf.subarray(prefix.length);
    },
    async destroyKid(kid) {
      const name = transitName(kid);
      keys.delete(name);
      destroyed.add(name);
    },
    async listNames() {
      return [...keys];
    },
    invalidate() {},
  };
}

const FISSION_OPENBAO_DIR = '/secrets/default/aura-openbao';

function readFissionFile(p, readFile) {
  if (typeof readFile === 'function') return String(readFile(p) || '').trim();
  try {
    return require('fs').readFileSync(p, 'utf8').trim();
  } catch (_) {
    return '';
  }
}

function envOrFission(env, key, readFile) {
  const fromEnv = env && env[key] != null ? String(env[key]).trim() : '';
  if (fromEnv) return fromEnv;
  return readFissionFile(`${FISSION_OPENBAO_DIR}/${key}`, readFile);
}

function envTransit(env = process.env, fetchImpl = global.fetch, readFile) {
  const addr = envOrFission(env, 'AURA_OPENBAO_ADDR', readFile).replace(/\/$/, '');
  const token = envOrFission(env, 'AURA_OPENBAO_TOKEN', readFile);
  const mount = (envOrFission(env, 'AURA_TRANSIT_MOUNT', readFile) || 'transit').replace(/^\/+|\/+$/g, '');
  if (!addr || !token) return null;
  if (typeof fetchImpl !== 'function') return null;

  async function call(method, path, body) {
    const url = `${addr}/v1/${mount}/${path.replace(/^\//, '')}`;
    const res = await fetchImpl(url, {
      method,
      headers: {
        'X-Vault-Token': token,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res || res.status >= 400) {
      const err = fail('transit_http');
      err.status = res && res.status;
      throw err;
    }
    if (res.status === 204) return {};
    return res.json();
  }

  async function ensureKey(name) {
    try {
      await call('POST', `keys/${name}`, { type: 'aes256-gcm96' });
    } catch (_) {
      /* already exists */
    }
    await call('POST', `keys/${name}/config`, { deletion_allowed: true });
  }

  return {
    async encrypt(kid, plaintext) {
      parseKid(kid);
      const name = transitName(kid);
      await ensureKey(name);
      const body = await call('POST', `encrypt/${name}`, {
        plaintext: Buffer.from(plaintext).toString('base64'),
      });
      const ct = body && body.data && body.data.ciphertext;
      if (!ct) throw fail('transit_http');
      return Buffer.from(String(ct), 'utf8');
    },
    async decrypt(kid, ciphertext) {
      parseKid(kid);
      const name = transitName(kid);
      const body = await call('POST', `decrypt/${name}`, {
        ciphertext: Buffer.from(ciphertext).toString('utf8'),
      });
      const pt = body && body.data && body.data.plaintext;
      if (!pt) throw fail('decrypt_failed');
      return Buffer.from(String(pt), 'base64');
    },
    async destroyKid(kid) {
      parseKid(kid);
      const name = transitName(kid);
      try {
        await call('DELETE', `keys/${name}`);
      } catch (err) {
        if (err && err.status === 404) return;
        throw err;
      }
    },
    async listNames() {
      const body = await call('GET', 'keys?list=true');
      return (body && body.data && body.data.keys) || [];
    },
    invalidate() {},
  };
}

async function shredSubject(transit, tenantId, userId) {
  const listed = await transit.listNames();
  const names = namesForErase(tenantId, userId, listed);
  const current = transitName(userId ? userKid(tenantId, userId, 1) : tenantKid(tenantId, 1));
  if (!names.includes(current)) names.push(current);
  for (const name of names) {
    const kid = name.replace(/\./g, ':');
    await transit.destroyKid(kid);
    if (typeof transit.invalidate === 'function') transit.invalidate(kid);
  }
  return names.length;
}

function transitFromEnv(env, fetchImpl) {
  return envTransit(env, fetchImpl);
}

module.exports = {
  ALG,
  userKid,
  tenantKid,
  transitName,
  parseKid,
  namesForErase,
  createMockTransit,
  envTransit,
  transitFromEnv,
  shredSubject,
  FISSION_OPENBAO_DIR,
};
