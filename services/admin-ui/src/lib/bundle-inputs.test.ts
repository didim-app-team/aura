import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import rawCases from '../../../control/testdata/inputs-schema.cases.json';
import {
  adminValueGaps,
  buildInputsPayload,
  inputValueError,
  inputsSchema,
  parseConfigSchemaJson,
  readConfigSchemaFromBundle,
  rowsFromInputs,
  seedInputs,
  sharedSecretRef,
  type InputItem,
} from './bundle-inputs';

// Same cases as services/control/inputs-schema.selftest.js (server parity).
const cases = rawCases as unknown as {
  valid: { name: string; inputs: unknown }[];
  invalid: { name: string; inputs: unknown }[];
  values: { item: InputItem; value: unknown; ok: boolean }[];
};

describe('bundle-inputs schema parity', () => {
  for (const c of cases.valid) {
    it(`valid: ${c.name}`, () => {
      expect(inputsSchema.safeParse(c.inputs).success).toBe(true);
    });
  }
  for (const c of cases.invalid) {
    it(`invalid: ${c.name}`, () => {
      expect(inputsSchema.safeParse(c.inputs).success).toBe(false);
    });
  }
  cases.values.forEach((c, i) => {
    it(`value #${i} ${c.item.type} ${JSON.stringify(c.value)}`, () => {
      expect(inputValueError(c.item, c.value) === null).toBe(c.ok);
    });
  });
});

const NOTION: InputItem[] = [
  { name: 'api_base', type: 'url', required: true },
  { name: 'admin_token', type: 'string', secret: true, required: true },
  { name: 'notion_token', type: 'string', secret: true, required: true, user_editable: true },
  { name: 'page_size', type: 'number' },
];

describe('buildInputsPayload', () => {
  it('splits plain admin values into config and secret refs into secret_refs', () => {
    const rows = rowsFromInputs(NOTION);
    rows[0].adminText = 'https://api.notion.com';
    rows[1].secretRef = sharedSecretRef('notion-admin', 'token');
    rows[3].adminText = '20';
    const out = buildInputsPayload(rows, { other: 1, admin_token: 'leak' });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.value.config).toEqual({ other: 1, api_base: 'https://api.notion.com', page_size: 20 });
    expect(out.value.secret_refs).toEqual({ admin_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' });
    expect(out.value.inputs[0]).toEqual({ name: 'api_base', type: 'url', required: true });
  });

  it('rejects bad values and bad items', () => {
    const rows = rowsFromInputs(NOTION);
    rows[0].adminText = 'ftp://x';
    expect(buildInputsPayload(rows, {}).ok).toBe(false);
    const dup = rowsFromInputs([NOTION[0], NOTION[0]]);
    expect(buildInputsPayload(dup, {}).ok).toBe(false);
  });

  it('lists locked required gaps', () => {
    const rows = rowsFromInputs(NOTION);
    expect(adminValueGaps(rows)).toEqual(['api_base', 'admin_token']);
    rows[0].adminText = 'https://a';
    rows[1].secretRef = sharedSecretRef('s', 'k');
    expect(adminValueGaps(rows)).toEqual([]);
  });

  it('prefills rows from saved source', () => {
    const rows = rowsFromInputs(NOTION, { api_base: 'https://a', page_size: 5 }, {
      admin_token: 'k8s:secret/aura-mcp-secrets/s#k',
    });
    expect(rows.map((r) => r.adminText)).toEqual(['https://a', '', '', '5']);
    expect(rows[1].secretRef).toBe('k8s:secret/aura-mcp-secrets/s#k');
  });
});

describe('config.schema.json', () => {
  it('parses valid schema only', () => {
    expect(parseConfigSchemaJson(JSON.stringify(NOTION))).toHaveLength(4);
    expect(parseConfigSchemaJson('{"a":1}')).toBeNull();
    expect(parseConfigSchemaJson('nope')).toBeNull();
  });

  it('reads from zip root', async () => {
    const zip = new JSZip();
    zip.file('main.js', 'module.exports = {}');
    zip.file('config.schema.json', JSON.stringify([NOTION[0]]));
    const blob = await zip.generateAsync({ type: 'blob' });
    const file = new File([blob], 'b.zip', { type: 'application/zip' });
    expect(await readConfigSchemaFromBundle(file)).toEqual([NOTION[0]]);
  });
});

describe('seedInputs', () => {
  it('moves plain input values out of Config entries', () => {
    const out = seedInputs(NOTION, { api_base: 'https://a', other: 1 });
    expect(out.config).toEqual({ other: 1 });
    expect(out.rows[0].adminText).toBe('https://a');
    expect(seedInputs(null, { a: 1 })).toEqual({ rows: [], config: { a: 1 } });
  });
});
