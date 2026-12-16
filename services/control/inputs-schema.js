'use strict';

/**
 * Bundle input items (`source_meta.inputs`) — declaration check + value check.
 * Contract: deploy/docs/bundle-inputs-user-secrets.md §1 · §5.
 * Shared cases: testdata/inputs-schema.cases.json (admin-ui Zod uses the same file).
 */

const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const TYPES = new Set(['string', 'number', 'boolean', 'select', 'url', 'multiline']);
const SECRET_TYPES = new Set(['string', 'multiline']);
const ITEM_KEYS = new Set([
  'name',
  'label',
  'description',
  'help_url',
  'placeholder',
  'type',
  'options',
  'secret',
  'required',
  'user_editable',
  'validate',
]);
const VALIDATE_KEYS = new Set(['pattern', 'min', 'max', 'max_length']);
const MAX_ITEMS = 64;
const MAX_TEXT = 2000;

// k8s:secret/<name>#<key> (ns default) · k8s:secret/<ns>/<name>#<key>
const DNS = '[a-z0-9]([-a-z0-9]*[a-z0-9])?';
const KEY = '[-._a-zA-Z0-9]+';
const INPUT_REF_RE = new RegExp(`^k8s:secret/(?:(${DNS})/)?(${DNS})#(${KEY})$`);

function allowedNamespaces() {
  const raw = process.env.AURA_INPUT_SECRETS_NAMESPACES || 'aura-mcp-secrets';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .concat(['default'])
  );
}

function fail(code, detail, status = 400, extra = {}) {
  const err = new Error(code);
  err.code = code;
  err.status = status;
  err.detail = detail;
  Object.assign(err, extra);
  return err;
}

function invalid(detail) {
  return fail('inputs_schema_invalid', detail);
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

function optString(item, key, i) {
  if (item[key] == null) return;
  if (typeof item[key] !== 'string' || item[key].length > MAX_TEXT) {
    throw invalid(`inputs[${i}].${key} must be a string (≤ ${MAX_TEXT})`);
  }
}

function optBool(item, key, i) {
  if (item[key] == null) return;
  if (typeof item[key] !== 'boolean') throw invalid(`inputs[${i}].${key} must be boolean`);
}

function isHttpUrl(s) {
  if (typeof s !== 'string') return false;
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

/**
 * @param {unknown} inputs
 * @returns {Array<object>|null}
 */
function validateInputs(inputs) {
  if (inputs == null) return null;
  if (!Array.isArray(inputs)) throw invalid('inputs must be an array');
  if (inputs.length > MAX_ITEMS) throw invalid(`inputs must have ≤ ${MAX_ITEMS} items`);
  const seen = new Set();
  inputs.forEach((item, i) => {
    if (!isPlainObject(item)) throw invalid(`inputs[${i}] must be an object`);
    for (const k of Object.keys(item)) {
      if (!ITEM_KEYS.has(k)) throw invalid(`inputs[${i}] unknown key "${k}"`);
    }
    if (typeof item.name !== 'string' || !NAME_RE.test(item.name)) {
      throw invalid(`inputs[${i}].name must match ${NAME_RE}`);
    }
    if (seen.has(item.name)) throw invalid(`inputs[${i}].name "${item.name}" is duplicated`);
    seen.add(item.name);
    if (!TYPES.has(item.type)) {
      throw invalid(`inputs[${i}].type must be one of ${[...TYPES].join('|')}`);
    }
    for (const k of ['label', 'description', 'placeholder']) optString(item, k, i);
    if (item.help_url != null && !isHttpUrl(item.help_url)) {
      throw invalid(`inputs[${i}].help_url must be http(s)`);
    }
    for (const k of ['secret', 'required', 'user_editable']) optBool(item, k, i);
    if (item.secret && !SECRET_TYPES.has(item.type)) {
      throw invalid(`inputs[${i}] secret items must be string|multiline`);
    }
    if (item.type === 'select') {
      if (
        !Array.isArray(item.options) ||
        item.options.length === 0 ||
        !item.options.every((o) => typeof o === 'string' && o.length > 0)
      ) {
        throw invalid(`inputs[${i}].options must be a non-empty string array`);
      }
    } else if (item.options != null) {
      throw invalid(`inputs[${i}].options only for type=select`);
    }
    if (item.validate != null) {
      const v = item.validate;
      if (!isPlainObject(v)) throw invalid(`inputs[${i}].validate must be an object`);
      for (const k of Object.keys(v)) {
        if (!VALIDATE_KEYS.has(k)) throw invalid(`inputs[${i}].validate unknown key "${k}"`);
      }
      if (v.pattern != null) {
        if (typeof v.pattern !== 'string') throw invalid(`inputs[${i}].validate.pattern must be a string`);
        try {
          new RegExp(v.pattern);
        } catch (_) {
          throw invalid(`inputs[${i}].validate.pattern is not a valid regex`);
        }
      }
      for (const k of ['min', 'max']) {
        if (v[k] != null && !Number.isFinite(v[k])) throw invalid(`inputs[${i}].validate.${k} must be a number`);
      }
      if (v.max_length != null && !(Number.isInteger(v.max_length) && v.max_length > 0)) {
        throw invalid(`inputs[${i}].validate.max_length must be a positive integer`);
      }
    }
  });
  return inputs;
}

/**
 * Check a user/admin value against one item (secret values are strings too).
 */
function validateInputValue(item, value) {
  const bad = (detail) => fail('input_value_invalid', detail, 400, { input: item.name });
  const v = item.validate || {};
  switch (item.type) {
    case 'string':
    case 'multiline':
    case 'url':
      if (typeof value !== 'string') throw bad(`${item.name} must be a string`);
      if (item.type === 'url' && !isHttpUrl(value)) throw bad(`${item.name} must be an http(s) URL`);
      if (v.max_length != null && value.length > v.max_length) {
        throw bad(`${item.name} must be ≤ ${v.max_length} characters`);
      }
      if (v.pattern != null && !new RegExp(v.pattern).test(value)) {
        throw bad(`${item.name} does not match the required format`);
      }
      return value;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) throw bad(`${item.name} must be a number`);
      if (v.min != null && value < v.min) throw bad(`${item.name} must be ≥ ${v.min}`);
      if (v.max != null && value > v.max) throw bad(`${item.name} must be ≤ ${v.max}`);
      return value;
    case 'boolean':
      if (typeof value !== 'boolean') throw bad(`${item.name} must be boolean`);
      return value;
    case 'select':
      if (!item.options.includes(value)) throw bad(`${item.name} must be one of ${item.options.join('|')}`);
      return value;
    default:
      throw bad(`${item.name} has unknown type`);
  }
}

function parseInputSecretRef(ref) {
  if (typeof ref !== 'string') return null;
  const m = INPUT_REF_RE.exec(ref.trim());
  if (!m) return null;
  const namespace = m[1] || 'default';
  if (!allowedNamespaces().has(namespace)) return null;
  return { namespace, name: m[3], key: m[5] };
}

/**
 * Admin values at registration: `config` (plain) + `secret_refs` (refs only).
 */
function validateAdminValues(inputs, config, secretRefs) {
  const refs = secretRefs == null ? {} : secretRefs;
  if (!isPlainObject(refs)) throw invalid('secret_refs must be an object');
  const items = new Map((inputs || []).map((it) => [it.name, it]));
  for (const [name, ref] of Object.entries(refs)) {
    const item = items.get(name);
    if (!item || !item.secret) throw invalid(`secret_refs.${name} must name a secret input`);
    if (!parseInputSecretRef(ref)) {
      throw fail('secrets_ref_unsupported', `secret_refs.${name} must be k8s:secret/<ns>/<name>#<key>`, 400);
    }
  }
  const cfg = isPlainObject(config) ? config : {};
  for (const item of items.values()) {
    if (!Object.prototype.hasOwnProperty.call(cfg, item.name)) continue;
    if (item.secret) {
      throw fail('inputs_secret_in_config', `config.${item.name} is a secret input — use secret_refs`, 400);
    }
    validateInputValue(item, cfg[item.name]);
  }
}

function hasAdminValue(item, config, secretRefs) {
  if (item.secret) return Boolean(secretRefs && secretRefs[item.name]);
  return Boolean(config && Object.prototype.hasOwnProperty.call(config, item.name) && config[item.name] != null);
}

/** Locked required items nobody can fill → activate refuses. */
function adminValueMissing(inputs, config, secretRefs) {
  if (!Array.isArray(inputs)) return [];
  return inputs
    .filter((it) => it.required && !it.user_editable && !hasAdminValue(it, config, secretRefs))
    .map((it) => it.name);
}

/**
 * What the executor of (kind, runtime) can do with input items (bundle-inputs-user-secrets.md §1.1).
 * Item definitions (label · type · required · admin value) work for every kind/runtime —
 * control-admin checks them at register/activate. Secret items and user values need the
 * executor to pick values at run time; only platform mcp-invoke does that today.
 */
function inputCapabilities(kind, runtime) {
  const picks = kind === 'mcp' && (runtime || 'nodejs') !== 'custom';
  return { secret: picks, user_editable: picks };
}

/** Throws inputs_capability_unsupported naming the offending items. */
function assertInputCapabilities(inputs, secretRefs, kind, runtime) {
  const caps = inputCapabilities(kind, runtime);
  const bad = [];
  for (const it of inputs || []) {
    if ((it.secret && !caps.secret) || (it.user_editable && !caps.user_editable)) bad.push(it.name);
  }
  if (!caps.secret && secretRefs && Object.keys(secretRefs).length) {
    for (const n of Object.keys(secretRefs)) if (!bad.includes(n)) bad.push(n);
  }
  if (bad.length) {
    throw fail(
      'inputs_capability_unsupported',
      `secret / user_editable items need kind=mcp with runtime nodejs|python (${kind}/${runtime || 'nodejs'})`,
      400,
      { inputs: bad }
    );
  }
}

module.exports = {
  inputCapabilities,
  assertInputCapabilities,
  validateInputs,
  validateInputValue,
  validateAdminValues,
  adminValueMissing,
  hasAdminValue,
  parseInputSecretRef,
};
