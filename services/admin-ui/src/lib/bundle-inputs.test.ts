import { describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import rawCases from '../../../control/testdata/inputs-schema.cases.json';
import {
  inputValueError,
  inputsSchema,
  parseConfigSchemaJson,
  parseSharedSecretRef,
  readConfigSchemaFromBundle,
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

describe('shared secret ref', () => {
  it('round-trips only aura-mcp-secrets refs', () => {
    const ref = sharedSecretRef('notion-admin', 'token');
    expect(ref).toBe('k8s:secret/aura-mcp-secrets/notion-admin#token');
    expect(parseSharedSecretRef(ref)).toEqual({ name: 'notion-admin', key: 'token' });
    expect(parseSharedSecretRef('k8s:secret/other/x#k')).toBeNull();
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
