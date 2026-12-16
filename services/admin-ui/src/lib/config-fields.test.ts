import { describe, expect, it } from 'vitest';
import rawCases from '../../../control/testdata/inputs-schema.cases.json';
import type { InputItem } from './bundle-inputs';
import {
  blankField,
  buildConfigPayload,
  fieldsFromConfig,
  fieldsFromSource,
  inputCapabilities,
  isDescribed,
  requiredGaps,
  unsupportedFields,
  type ConfigField,
} from './config-fields';

const cases = rawCases as unknown as {
  capabilities: { kind: string; runtime: string; secret: boolean; user_editable: boolean }[];
};

const MCP = inputCapabilities('mcp', 'nodejs');
const AGENT = inputCapabilities('agent', 'nodejs');
const REF = 'k8s:secret/aura-mcp-secrets/notion-admin#token';

function field(p: Partial<ConfigField>): ConfigField {
  return { ...blankField(), ...p };
}

describe('inputCapabilities parity', () => {
  it('matches the server table', () => {
    for (const c of cases.capabilities) {
      expect(inputCapabilities(c.kind, c.runtime)).toEqual({ secret: c.secret, user_editable: c.user_editable });
    }
  });
});

describe('buildConfigPayload', () => {
  it('plain rows stay plain config (legacy: inputs null)', () => {
    const r = buildConfigPayload(
      [field({ key: 'n', value: '3' }), field({ key: 'tools', value: '[{"server":"a"}]' }), field({ key: '' })],
      AGENT
    );
    expect(r).toEqual({ ok: true, value: { config: { n: 3, tools: [{ server: 'a' }] }, inputs: null, secret_refs: null } });
  });

  it('described rows become items; type inferred from the value', () => {
    const r = buildConfigPayload(
      [
        field({ key: 'days', value: '3', description: 'Forecast days', required: true }),
        field({ key: 'tz', value: 'auto', label: 'Timezone' }),
        field({ key: 'model', value: 'aura-default' }),
      ],
      AGENT
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.inputs).toEqual([
      { name: 'days', type: 'number', description: 'Forecast days', required: true },
      { name: 'tz', type: 'string', label: 'Timezone' },
    ]);
    expect(r.value.config).toEqual({ days: 3, tz: 'auto', model: 'aura-default' });
  });

  it('blank value on an item → no admin value; gap reported when required', () => {
    const fields = [field({ key: 'token', type: 'string', required: true })];
    const r = buildConfigPayload(fields, AGENT);
    expect(r.ok && r.value.config).toEqual({});
    expect(requiredGaps(fields)).toEqual(['token']);
    expect(requiredGaps([field({ key: 'token', type: 'string', required: true, user_editable: true })])).toEqual([]);
  });

  it('secret rows go to secret_refs, never config', () => {
    const r = buildConfigPayload(
      [field({ key: 'admin_token', secret: true, required: true, user_editable: true, secretRef: REF })],
      MCP
    );
    expect(r.ok && r.value).toEqual({
      config: {},
      inputs: [{ name: 'admin_token', type: 'string', required: true, secret: true, user_editable: true }],
      secret_refs: { admin_token: REF },
    });
    const typed = buildConfigPayload([field({ key: 'k', secret: true, value: 'plain' })], MCP);
    expect(typed.ok).toBe(false);
  });

  it('secret / user value refused where the executor cannot pick values', () => {
    for (const p of [{ secret: true }, { user_editable: true }]) {
      const r = buildConfigPayload([field({ key: 'k', ...p })], AGENT);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^k: /);
    }
    expect(unsupportedFields([field({ key: 'k', secret: true }), field({ key: 'x' })], AGENT)).toEqual(['k']);
    expect(unsupportedFields([field({ key: 'k', secret: true })], MCP)).toEqual([]);
  });

  it('rejects duplicate keys, JSON on described rows and bad values', () => {
    expect(buildConfigPayload([field({ key: 'a' }), field({ key: 'a' })], AGENT).ok).toBe(false);
    expect(buildConfigPayload([field({ key: 'a', value: '{"x":1}', label: 'A' })], AGENT).ok).toBe(false);
    expect(buildConfigPayload([field({ key: 'a', type: 'number', value: 'x' })], AGENT).ok).toBe(false);
    expect(buildConfigPayload([field({ key: 'a', type: 'select', options: ['us'], value: 'kr' })], AGENT).ok).toBe(false);
    expect(buildConfigPayload([field({ key: 'Bad', label: 'b' })], AGENT).ok).toBe(false);
  });
});

describe('fieldsFromSource round trip', () => {
  it('items first, remaining config after; unedited item keys kept', () => {
    const inputs: InputItem[] = [
      {
        name: 'days',
        type: 'number',
        label: 'Days',
        help_url: 'https://example.com',
        validate: { min: 1, max: 16 },
      },
      { name: 'admin_token', type: 'string', secret: true, required: true },
    ];
    const fields = fieldsFromSource({ days: 3, model: 'x' }, inputs, { admin_token: REF });
    expect(fields.map((f) => f.key)).toEqual(['days', 'admin_token', 'model']);
    expect(isDescribed(fields[2])).toBe(false);
    const r = buildConfigPayload(fields, MCP);
    expect(r.ok && r.value).toEqual({
      config: { days: 3, model: 'x' },
      inputs,
      secret_refs: { admin_token: REF },
    });
  });

  it('config.schema.json seed: invalid admin value and locked gaps', () => {
    const notion: InputItem[] = [
      { name: 'api_base', type: 'url', required: true },
      { name: 'admin_token', type: 'string', secret: true, required: true },
      { name: 'notion_token', type: 'string', secret: true, required: true, user_editable: true },
    ];
    const fields = fieldsFromSource({ api_base: 'ftp://x' }, notion, null);
    expect(buildConfigPayload(fields, MCP).ok).toBe(false);
    expect(requiredGaps(fields)).toEqual(['admin_token']);
    fields[0].value = '';
    expect(requiredGaps(fields)).toEqual(['api_base', 'admin_token']);
  });

  it('empty config → one blank row', () => {
    expect(fieldsFromConfig({})).toEqual([blankField()]);
    expect(fieldsFromSource(null, null, null)).toEqual([blankField()]);
  });
});
