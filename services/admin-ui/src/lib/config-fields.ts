import type { ConfigEntry } from './config-entries';
import { formatValue } from './config-entries';
import {
  adminValueFromText,
  inputValueError,
  inputsSchema,
  parseSharedSecretRef,
  textFromAdminValue,
  type InputItem,
  type InputType,
} from './bundle-inputs';

/**
 * One Config table for bundle registration (bundle-inputs-user-secrets.md §6.1).
 * A row with no description and no checks is plain config. Once it has a label, description,
 * explicit type or any check, it also becomes an input item (`source_meta.inputs`).
 * Wire shape is unchanged: config + inputs + secret_refs.
 */

export type FieldType = 'auto' | InputType;

export type ConfigField = ConfigEntry & {
  /** 'auto' = plain value; inferred (number/boolean/string) when the row is described. */
  type: FieldType;
  label?: string;
  description?: string;
  required?: boolean;
  secret?: boolean;
  user_editable?: boolean;
  /** type=select. */
  options?: string[];
  pattern?: string;
  /** Secret admin value: `k8s:secret/aura-mcp-secrets/<name>#<key>` ('' = none). */
  secretRef: string;
  /** Item keys this table does not edit (help_url, placeholder, validate.min…) — kept as-is. */
  extra?: Partial<InputItem>;
};

export type FieldCapabilities = { secret: boolean; user_editable: boolean };

/** Same rule as services/control/inputs-schema.js inputCapabilities. */
export function inputCapabilities(kind: string, runtime: string | undefined): FieldCapabilities {
  const picks = kind === 'mcp' && (runtime || 'nodejs') !== 'custom';
  return { secret: picks, user_editable: picks };
}

export function blankField(): ConfigField {
  return { key: '', value: '', type: 'auto', secretRef: '' };
}

/** Plain rows from a config object (one blank row when empty). */
export function fieldsFromConfig(config: Record<string, unknown> | null | undefined): ConfigField[] {
  const keys = Object.keys(config || {});
  if (keys.length === 0) return [blankField()];
  return keys.map((key) => ({
    ...blankField(),
    key,
    value: formatValue((config as Record<string, unknown>)[key]),
  }));
}

/** Saved source / config.schema.json: items first (in order), then the remaining config keys. */
export function fieldsFromSource(
  config: Record<string, unknown> | null | undefined,
  inputs: InputItem[] | null | undefined,
  secretRefs: Record<string, string> | null | undefined
): ConfigField[] {
  const cfg = config || {};
  const items = inputs || [];
  const named = new Set(items.map((it) => it.name));
  const out: ConfigField[] = items.map((it) => {
    const { name, type, label, description, required, secret, user_editable, options, validate, ...rest } = it;
    const { pattern, ...validateRest } = validate || {};
    const extra: Partial<InputItem> = { ...rest };
    if (Object.keys(validateRest).length) extra.validate = validateRest;
    return {
      key: name,
      value: secret ? '' : textFromAdminValue(cfg[name]),
      type,
      label,
      description,
      required,
      secret,
      user_editable,
      options,
      pattern,
      secretRef: (secret && secretRefs && secretRefs[name]) || '',
      extra: Object.keys(extra).length ? extra : undefined,
    };
  });
  for (const key of Object.keys(cfg)) {
    if (!named.has(key)) out.push({ ...blankField(), key, value: formatValue(cfg[key]) });
  }
  return out.length ? out : [blankField()];
}

/** Described rows become input items. */
export function isDescribed(f: ConfigField): boolean {
  return Boolean(
    f.type !== 'auto' ||
      (f.label || '').trim() ||
      (f.description || '').trim() ||
      f.required ||
      f.secret ||
      f.user_editable ||
      f.extra
  );
}

function parsePlain(raw: string): unknown {
  const t = raw.trim();
  if (t === '') return '';
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

/** 'auto' on a described row → type from the value; null when the value is JSON. */
function inferType(f: ConfigField): InputType | null {
  if (f.type !== 'auto') return f.type;
  if (f.secret) return 'string';
  const v = parsePlain(f.value || '');
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  if (v === null || typeof v === 'object') return null;
  return 'string';
}

function itemFromField(f: ConfigField, type: InputType): InputItem {
  const out: Record<string, unknown> = { ...(f.extra || {}), name: f.key.trim(), type };
  const text = (k: 'label' | 'description') => (f[k] || '').trim();
  if (text('label')) out.label = text('label');
  if (text('description')) out.description = text('description');
  if (f.required) out.required = true;
  if (f.secret) out.secret = true;
  if (f.user_editable) out.user_editable = true;
  if (type === 'select') out.options = (f.options || []).filter(Boolean);
  const validate: Record<string, unknown> = { ...((f.extra && f.extra.validate) || {}) };
  if ((type === 'string' || type === 'multiline') && (f.pattern || '').trim()) {
    validate.pattern = (f.pattern || '').trim();
  } else {
    delete validate.pattern;
  }
  if (Object.keys(validate).length) out.validate = validate;
  else delete out.validate;
  return out as InputItem;
}

export type ConfigPayload = {
  config: Record<string, unknown>;
  /** null = no described rows (legacy path). */
  inputs: InputItem[] | null;
  secret_refs: Record<string, string> | null;
};

/** Table → POST /v1/sources fields. Errors name the row key. */
export function buildConfigPayload(
  fields: ConfigField[],
  caps: FieldCapabilities
): { ok: true; value: ConfigPayload } | { ok: false; error: string } {
  const config: Record<string, unknown> = {};
  const items: InputItem[] = [];
  const secretRefs: Record<string, string> = {};
  const seen = new Set<string>();
  for (const f of fields) {
    const key = (f.key || '').trim();
    if (!key) continue;
    if (seen.has(key)) return { ok: false, error: `${key}: duplicate key` };
    seen.add(key);
    if (!isDescribed(f)) {
      config[key] = parsePlain(f.value ?? '');
      continue;
    }
    if (f.secret && !caps.secret) {
      return { ok: false, error: `${key}: Secret needs an MCP bundle on nodejs/python` };
    }
    if (f.user_editable && !caps.user_editable) {
      return { ok: false, error: `${key}: Allow user value needs an MCP bundle on nodejs/python` };
    }
    const type = inferType(f);
    if (!type) {
      return { ok: false, error: `${key}: JSON values cannot have a description — pick a type or clear it` };
    }
    const item = itemFromField(f, type);
    items.push(item);
    if (f.secret) {
      if ((f.value || '').trim()) {
        return { ok: false, error: `${key}: secret values are not typed here — pick a shared Secret key` };
      }
      if (f.secretRef.trim()) {
        if (!parseSharedSecretRef(f.secretRef)) return { ok: false, error: `${key}: choose a shared secret key` };
        secretRefs[key] = f.secretRef.trim();
      }
      continue;
    }
    const v = adminValueFromText(item, f.value || '');
    if (v === undefined) continue;
    const err = inputValueError(item, v);
    if (err) return { ok: false, error: `${key}: ${err}` };
    config[key] = v;
  }
  const parsed = inputsSchema.safeParse(items);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const idx = typeof issue.path[0] === 'number' ? issue.path[0] : -1;
    const name = idx >= 0 && items[idx] ? items[idx].name : 'inputs';
    return { ok: false, error: `${name}: ${issue.message}` };
  }
  return {
    ok: true,
    value: {
      config,
      inputs: items.length ? items : null,
      secret_refs: Object.keys(secretRefs).length ? secretRefs : null,
    },
  };
}

/** Required rows users cannot fill and without an admin value → activate will refuse. */
export function requiredGaps(fields: ConfigField[]): string[] {
  return fields
    .filter((f) => (f.key || '').trim() && f.required && !f.user_editable)
    .filter((f) => (f.secret ? !f.secretRef.trim() : !(f.value || '').trim()))
    .map((f) => f.key.trim());
}

/** Rows that use checks the current kind/runtime cannot run (shown as a warning). */
export function unsupportedFields(fields: ConfigField[], caps: FieldCapabilities): string[] {
  return fields
    .filter((f) => (f.key || '').trim())
    .filter((f) => (f.secret && !caps.secret) || (f.user_editable && !caps.user_editable))
    .map((f) => f.key.trim());
}
