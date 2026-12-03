'use strict';

const fs = require('fs');
const path = require('path');

const K8S_SECRET_RE =
  /^k8s:secret\/([a-z0-9]([-a-z0-9]*[a-z0-9])?)$/i;

/**
 * @param {unknown} ref
 * @returns {{ name: string, namespace: string } | null}
 */
function parseK8sSecretRef(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  const m = K8S_SECRET_RE.exec(ref.trim());
  if (!m) return null;
  return { name: m[1], namespace: 'default' };
}

function fail(code) {
  const err = new Error(code);
  err.code = code;
  err.status = 422;
  return err;
}

/**
 * Read Fission-mounted Secret dir → plain object (key = filename).
 * @param {unknown} ref
 * @param {object} [opts]
 * @param {string} [opts.mountRoot]
 * @param {string} [opts.namespace]
 * @param {(p: string) => string[]} [opts.readdir]
 * @param {(p: string, enc: string) => string} [opts.readFile]
 */
function resolveSecrets(ref, opts) {
  const o = opts || {};
  if (ref == null || ref === '') return null;
  if (typeof ref === 'object' && !Array.isArray(ref)) {
    return { ...ref };
  }
  if (typeof ref !== 'string') {
    throw fail('secrets_ref_unsupported');
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('k8s:') && !parseK8sSecretRef(trimmed)) {
    throw fail('secrets_ref_unsupported');
  }
  const parsed = parseK8sSecretRef(trimmed);
  if (!parsed) {
    // Non-k8s schemes: pass through for bundle env fallback.
    return trimmed;
  }

  const mountRoot = o.mountRoot || '/secrets';
  const ns = o.namespace || parsed.namespace;
  const dir = path.join(mountRoot, ns, parsed.name);
  const readdir = o.readdir || ((p) => fs.readdirSync(p));
  const readFile =
    o.readFile || ((p, enc) => fs.readFileSync(p, enc || 'utf8'));

  let names;
  try {
    names = readdir(dir);
  } catch (_) {
    throw fail('secrets_unresolved');
  }
  if (!Array.isArray(names) || names.length === 0) {
    throw fail('secrets_unresolved');
  }

  /** @type {Record<string, string>} */
  const out = {};
  for (const name of names) {
    if (!name || name.startsWith('.')) continue;
    try {
      out[name] = String(readFile(path.join(dir, name), 'utf8')).trim();
    } catch (_) {
      throw fail('secrets_unresolved');
    }
  }
  if (!Object.keys(out).length) {
    throw fail('secrets_unresolved');
  }
  return out;
}

module.exports = {
  parseK8sSecretRef,
  resolveSecrets,
};
