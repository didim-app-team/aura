import { describe, expect, it } from 'vitest';
import {
  isPlatformRow,
  listRowInfo,
  sourceDetailView,
  type SourceDetailBody,
  type SourceListRow,
} from './source-detail';

const row: SourceListRow = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'mcp',
  name: 'notion',
  version: '1.0.0',
  runtime: 'nodejs',
  status: 'active',
  created_at: '2026-12-28T00:00:00Z',
  catalog: 'tenant',
};

const base: SourceDetailBody = {
  ...row,
  entrypoint: 'main:factory',
  function: null,
  checksum: 'abc123',
  config: {},
  inputs: null,
  secret_refs: null,
  egress_hosts: null,
};

const asMap = (fields: { key: string; value: string }[]) =>
  Object.fromEntries(fields.map((f) => [f.key, f.value]));

describe('sourceDetailView', () => {
  it('lists basic info and leaves empty sections empty', () => {
    const view = sourceDetailView(base, row);
    expect(asMap(view.info)).toEqual({
      kind: 'mcp',
      name: 'notion',
      version: '1.0.0',
      runtime: 'nodejs',
      status: 'active',
      entrypoint: 'main:factory',
      id: row.id,
      checksum: 'abc123',
      created_at: '2026-12-28T00:00:00Z',
    });
    expect(view.config).toEqual([]);
    expect(view.inputs).toEqual([]);
    expect(view.egressHosts).toEqual([]);
  });

  it('treats null config as empty', () => {
    expect(sourceDetailView({ ...base, config: null }).config).toEqual([]);
  });

  it('shows function for custom runtimes', () => {
    const info = asMap(
      sourceDetailView({ ...base, runtime: 'custom', entrypoint: null, function: 'aura-mcp-invoke-x' }).info
    );
    expect(info.function).toBe('aura-mcp-invoke-x');
    expect(info).not.toHaveProperty('entrypoint');
  });

  it('takes display_name from config, else from the list row', () => {
    const fromConfig = sourceDetailView({ ...base, config: { display_name: ' Notion ' } }, row);
    expect(asMap(fromConfig.info).display_name).toBe('Notion');
    const fromRow = sourceDetailView(base, { ...row, display_name: 'Row name' });
    expect(asMap(fromRow.info).display_name).toBe('Row name');
  });

  it('formats config values readably and keeps reference strings', () => {
    const view = sourceDetailView({
      ...base,
      config: {
        a2a_secrets_ref: 'k8s:secret/a2a',
        limit: 3,
        on: false,
        none: null,
        blank: '',
        tools: ['a', 'b'],
        nested: { x: 1 },
      },
    });
    expect(asMap(view.config)).toEqual({
      a2a_secrets_ref: 'k8s:secret/a2a',
      limit: '3',
      on: 'false',
      none: 'null',
      blank: '""',
      tools: '[\n  "a",\n  "b"\n]',
      nested: '{\n  "x": 1\n}',
    });
  });

  it('describes inputs without repeating their config values', () => {
    const view = sourceDetailView({
      ...base,
      config: { mode: 'fast' },
      inputs: [
        {
          name: 'mode',
          label: 'Mode',
          description: 'Speed',
          type: 'select',
          options: ['fast', 'slow'],
          required: true,
          user_editable: true,
        },
        { name: 'count', type: 'number', validate: { min: 0, max: 5 } },
      ],
    });
    expect(asMap(view.config)).toEqual({ mode: 'fast' });
    expect(view.inputs[0].name).toBe('mode');
    expect(asMap(view.inputs[0].fields)).toEqual({
      label: 'Mode',
      description: 'Speed',
      type: 'select',
      required: 'true',
      secret: 'false',
      user_editable: 'true',
      options: 'fast, slow',
    });
    expect(view.inputs[0].secretRef).toBeUndefined();
    expect(asMap(view.inputs[1].fields)).toEqual({
      label: '-',
      description: '-',
      type: 'number',
      required: 'false',
      secret: 'false',
      user_editable: 'false',
      validate: 'min=0, max=5',
    });
  });

  it('shows only the secret reference and never the config value', () => {
    const ref = 'k8s:secret/aura-mcp-secrets/notion-admin#token';
    const view = sourceDetailView({
      ...base,
      config: { token: 'leaked-1', other: 'leaked-2', plain: 'ok' },
      inputs: [
        { name: 'token', type: 'string', secret: true },
        { name: 'other', type: 'string', secret: true },
      ],
      secret_refs: { token: ref },
    });
    expect(view.inputs.map((i) => i.secretRef)).toEqual([ref, null]);
    expect(asMap(view.config)).toEqual({ plain: 'ok' });
    expect(JSON.stringify(view)).not.toContain('leaked');
  });

  it('hides a secret display_name and values that are not references', () => {
    const view = sourceDetailView(
      {
        ...base,
        config: { display_name: 'leaked-3', orphan: 'leaked-4' },
        inputs: [{ name: 'display_name', type: 'string', secret: true }],
        secret_refs: { display_name: 'leaked-5', orphan: 'k8s:secret/aura-mcp-secrets/x#y' },
      },
      { ...row, display_name: 'leaked-3' }
    );
    expect(asMap(view.info)).not.toHaveProperty('display_name');
    expect(view.inputs[0].secretRef).toBeNull();
    expect(JSON.stringify(view)).not.toContain('leaked');
  });

  it('lists egress hosts', () => {
    expect(sourceDetailView({ ...base, egress_hosts: ['api.notion.com:443'] }).egressHosts).toEqual([
      'api.notion.com:443',
    ]);
  });
});

describe('platform rows', () => {
  it('uses only what the list row has', () => {
    const platform = { ...row, catalog: 'platform', display_name: 'Notion' };
    expect(isPlatformRow(platform)).toBe(true);
    expect(isPlatformRow(row)).toBe(false);
    expect(asMap(listRowInfo(platform))).toEqual({
      kind: 'mcp',
      name: 'notion',
      display_name: 'Notion',
      version: '1.0.0',
      runtime: 'nodejs',
      status: 'active',
      id: row.id,
      created_at: '2026-12-28T00:00:00Z',
    });
  });
});
