import JSZip from 'jszip';
import { z } from 'zod';

/**
 * Bundle input items (`source_meta.inputs`) — mirrors services/control/inputs-schema.js.
 * Contract: deploy/docs/bundle-inputs-user-secrets.md §1. Shared cases:
 * services/control/testdata/inputs-schema.cases.json (bundle-inputs.test.ts).
 */

export const INPUT_TYPES = ['string', 'number', 'boolean', 'select', 'url', 'multiline'] as const;
export type InputType = (typeof INPUT_TYPES)[number];
export const CONFIG_SCHEMA_FILENAME = 'config.schema.json';
export const INPUT_SECRETS_NAMESPACE = 'aura-mcp-secrets';

const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
const MAX_TEXT = 2000;

function isHttpUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

const validateSchema = z
  .object({
    pattern: z
      .string()
      .refine((p) => {
        try {
          new RegExp(p);
          return true;
        } catch {
          return false;
        }
      }, 'not a valid regex')
      .optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    max_length: z.number().int().positive().optional(),
  })
  .strict();

export const inputItemSchema = z
  .object({
    name: z.string().regex(NAME_RE, 'name must be lower_snake (a-z, 0-9, _)'),
    label: z.string().max(MAX_TEXT).optional(),
    description: z.string().max(MAX_TEXT).optional(),
    help_url: z.string().refine(isHttpUrl, 'help_url must be http(s)').optional(),
    placeholder: z.string().max(MAX_TEXT).optional(),
    type: z.enum(INPUT_TYPES),
    options: z.array(z.string().min(1)).min(1).optional(),
    secret: z.boolean().optional(),
    required: z.boolean().optional(),
    user_editable: z.boolean().optional(),
    validate: validateSchema.optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.secret && item.type !== 'string' && item.type !== 'multiline') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'secret items must be string|multiline' });
    }
    if (item.type === 'select' && !item.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'select needs options' });
    }
    if (item.type !== 'select' && item.options) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'options only for type=select' });
    }
  });

export type InputItem = z.infer<typeof inputItemSchema>;

export const inputsSchema = z
  .array(inputItemSchema)
  .max(64)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((it, i) => {
      if (seen.has(it.name)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'name'], message: `duplicate name ${it.name}` });
      }
      seen.add(it.name);
    });
  })
  .nullable();

/** Value check — same rules as the server's validateInputValue. Returns an error string or null. */
export function inputValueError(item: InputItem, value: unknown): string | null {
  const v = item.validate || {};
  switch (item.type) {
    case 'string':
    case 'multiline':
    case 'url':
      if (typeof value !== 'string') return 'must be text';
      if (item.type === 'url' && !isHttpUrl(value)) return 'must be an http(s) URL';
      if (v.max_length != null && value.length > v.max_length) return `≤ ${v.max_length} characters`;
      if (v.pattern != null && !new RegExp(v.pattern).test(value)) return 'does not match the required format';
      return null;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'must be a number';
      if (v.min != null && value < v.min) return `must be ≥ ${v.min}`;
      if (v.max != null && value > v.max) return `must be ≤ ${v.max}`;
      return null;
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true/false';
    case 'select':
      return (item.options || []).includes(value as string) ? null : 'pick one of the options';
    default:
      return 'unknown type';
  }
}

/** Editor row: the item plus its admin value (plain → config, secret → secret_refs). */
export type InputRow = {
  item: InputItem;
  /** Plain item admin value as typed text ('' = none). */
  adminText: string;
  /** Secret item admin value: `k8s:secret/<ns>/<name>#<key>` ('' = none). */
  secretRef: string;
};

export function newInputRow(): InputRow {
  return { item: { name: '', type: 'string' }, adminText: '', secretRef: '' };
}

/** Typed admin value from editor text, or undefined when empty. */
export function adminValueFromText(item: InputItem, text: string): unknown {
  const t = text.trim();
  if (t === '') return undefined;
  if (item.type === 'number') return Number(t);
  if (item.type === 'boolean') return t === 'true';
  return item.type === 'multiline' ? text : t;
}

export function textFromAdminValue(v: unknown): string {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

export function sharedSecretRef(name: string, key: string): string {
  return `k8s:secret/${INPUT_SECRETS_NAMESPACE}/${name}#${key}`;
}

export function parseSharedSecretRef(ref: string): { name: string; key: string } | null {
  const m = /^k8s:secret\/aura-mcp-secrets\/([a-z0-9]([-a-z0-9]*[a-z0-9])?)#([-._a-zA-Z0-9]+)$/.exec(ref.trim());
  return m ? { name: m[1], key: m[3] } : null;
}

export type InputsPayload = {
  inputs: InputItem[];
  config: Record<string, unknown>;
  secret_refs: Record<string, string>;
};

/**
 * Editor rows + base Config → POST /v1/sources fields.
 * Plain admin values are merged into config (overriding a same-named Config entry);
 * secret items never land in config.
 */
export function buildInputsPayload(
  rows: InputRow[],
  baseConfig: Record<string, unknown>
): { ok: true; value: InputsPayload } | { ok: false; error: string } {
  const items = rows.map((r) => stripEmpty(r.item));
  const parsed = inputsSchema.safeParse(items);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `inputs: ${issue.path.join('.')} ${issue.message}`.trim() };
  }
  const config = { ...baseConfig };
  const secret_refs: Record<string, string> = {};
  for (const r of rows) {
    const item = stripEmpty(r.item);
    if (item.secret) {
      delete config[item.name];
      if (r.secretRef.trim()) {
        if (!parseSharedSecretRef(r.secretRef)) {
          return { ok: false, error: `${item.name}: choose a shared secret key` };
        }
        secret_refs[item.name] = r.secretRef.trim();
      }
      continue;
    }
    const v = adminValueFromText(item, r.adminText);
    if (v === undefined) continue;
    const err = inputValueError(item, v);
    if (err) return { ok: false, error: `${item.name}: ${err}` };
    config[item.name] = v;
  }
  return { ok: true, value: { inputs: items, config, secret_refs } };
}

/** Locked required items without admin value → activate will refuse. */
export function adminValueGaps(rows: InputRow[]): string[] {
  return rows
    .filter((r) => r.item.required && !r.item.user_editable)
    .filter((r) => (r.item.secret ? !r.secretRef.trim() : r.adminText.trim() === ''))
    .map((r) => r.item.name);
}

/** Rows from saved source / config.schema.json (+ config for plain admin values). */
export function rowsFromInputs(
  inputs: InputItem[] | null | undefined,
  config: Record<string, unknown> = {},
  secretRefs: Record<string, string> | null = null
): InputRow[] {
  return (inputs || []).map((item) => ({
    item,
    adminText: item.secret ? '' : textFromAdminValue(config[item.name]),
    secretRef: item.secret ? (secretRefs && secretRefs[item.name]) || '' : '',
  }));
}

function stripEmpty(item: InputItem): InputItem {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(item)) {
    if (v === undefined || v === '' || v === false) continue;
    if (k === 'validate' && v && typeof v === 'object' && Object.keys(v).length === 0) continue;
    out[k] = v;
  }
  return out as InputItem;
}

/** `config.schema.json` text → items (seed only; null when invalid). */
export function parseConfigSchemaJson(text: string): InputItem[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const r = inputsSchema.safeParse(parsed);
  return r.success && r.data ? r.data : null;
}

/** Zip root (or one nested folder) `config.schema.json`. */
export async function readConfigSchemaFromBundle(file: File): Promise<InputItem[] | null> {
  const name = (file.name || '').toLowerCase();
  const isZip =
    name.endsWith('.zip') || file.type === 'application/zip' || file.type === 'application/x-zip-compressed';
  if (!isZip) return null;
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const entry =
    zip.file(CONFIG_SCHEMA_FILENAME) ||
    zip.file(`./${CONFIG_SCHEMA_FILENAME}`) ||
    (() => {
      const nested = Object.keys(zip.files).find(
        (p) => p.endsWith(`/${CONFIG_SCHEMA_FILENAME}`) && p.split('/').filter(Boolean).length === 2
      );
      return nested ? zip.file(nested) : null;
    })();
  if (!entry) return null;
  return parseConfigSchemaJson(await entry.async('string'));
}

/**
 * Seed rows + split config: plain input values move from Config entries into the row's
 * admin value so they show once (prefill from source / zip defaults).
 */
export function seedInputs(
  inputs: InputItem[] | null | undefined,
  config: Record<string, unknown>,
  secretRefs: Record<string, string> | null = null
): { rows: InputRow[]; config: Record<string, unknown> } {
  const rows = rowsFromInputs(inputs, config, secretRefs);
  const rest = { ...config };
  for (const r of rows) delete rest[r.item.name];
  return { rows, config: rest };
}
