'use strict';

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

function loadResolveSecrets() {
  const candidates = [
    path.join(__dirname, '..', '..', 'secrets-resolver', 'resolve-secrets.js'),
    path.join(__dirname, 'resolve-secrets.js'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return require(p).resolveSecrets;
  }
  return null;
}

function materializeSecrets(secretsRef, deps) {
  const d = deps || {};
  if (typeof d.resolveSecrets === 'function') {
    return d.resolveSecrets(secretsRef);
  }
  const resolveSecrets = loadResolveSecrets();
  if (typeof resolveSecrets !== 'function') {
    return secretsRef == null ? null : secretsRef;
  }
  return resolveSecrets(secretsRef, {
    mountRoot: d.secretsMountRoot || process.env.AURA_SECRETS_MOUNT_ROOT || '/secrets',
  });
}

function isModuleEntrypoint(entrypoint) {
  if (typeof entrypoint !== 'string') return false;
  const i = entrypoint.indexOf(':');
  if (i <= 0 || i !== entrypoint.lastIndexOf(':')) return false;
  const mod = entrypoint.slice(0, i);
  const attr = entrypoint.slice(i + 1);
  if (!attr || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(attr)) return false;
  if (mod.startsWith('aura')) return false;
  return true;
}

function sha256Prefixed(buf) {
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

function loadFactoryFromBundle(bytes, entrypoint) {
  const path = require('path');
  const fs = require('fs');
  const candidates = [
    path.join(__dirname, '..', '..', 'object-store', 'bundle-zip.js'),
    path.join(__dirname, 'bundle-zip.js'),
  ];
  let load;
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      load = require(p).loadJsFactory;
      break;
    }
  }
  if (typeof load !== 'function') {
    const err = new Error('object_store_module_missing');
    err.status = 500;
    throw err;
  }
  try {
    return load(bytes, entrypoint, require);
  } catch (err) {
    if (err && err.message === 'factory_export_missing') {
      err.status = err.status || 500;
    }
    throw err;
  }
}

/**
 * Signed bundle only. Caller has already required sig_uri.
 * @param {object} source
 * @param {object} cfg
 * @param {object} deps — loadBundle(source) -> bytes, secrets_ref, resolveSecrets?
 */
async function openBundleFactory(source, cfg, deps) {
  const d = deps || {};
  if (typeof d.loadBundle !== 'function') {
    const err = new Error('bundle_missing');
    err.status = 422;
    throw err;
  }
  const raw = await d.loadBundle(source);
  if (raw == null) {
    const err = new Error('bundle_missing');
    err.status = 422;
    throw err;
  }
  const body = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const digest = sha256Prefixed(body);
  if (digest !== source.checksum) {
    const err = new Error('bundle_checksum_mismatch');
    err.status = 422;
    throw err;
  }
  const factory = loadFactoryFromBundle(body, source.entrypoint);
  // inputs path hands over already-selected secrets (null allowed); legacy path reads secrets_ref.
  const secrets =
    d.secrets !== undefined ? d.secrets : materializeSecrets(d.secrets_ref || null, d);
  const instance = await Promise.resolve(factory(cfg, secrets));
  if (!instance || typeof instance !== 'object') {
    const err = new Error('factory_instance_missing');
    err.status = 500;
    throw err;
  }
  return {
    async listTools(ctx) {
      const fn = instance.listTools || instance.list_tools;
      if (typeof fn !== 'function') {
        const err = new Error('factory_list_missing');
        err.status = 500;
        throw err;
      }
      return fn.call(instance, ctx);
    },
    async runTool(ctx) {
      const fn = instance.runTool || instance.run_tool;
      if (typeof fn !== 'function') {
        const err = new Error('factory_run_missing');
        err.status = 500;
        throw err;
      }
      return fn.call(instance, ctx);
    },
  };
}

module.exports = {
  isModuleEntrypoint,
  sha256Prefixed,
  loadFactoryFromBundle,
  materializeSecrets,
  openBundleFactory,
};
