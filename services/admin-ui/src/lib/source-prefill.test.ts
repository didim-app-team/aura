import { describe, expect, it } from 'vitest';
import {
  prefillFromSource,
  suggestNextVersion,
  type SourceDetail,
} from './source-prefill';

describe('suggestNextVersion', () => {
  it('bumps semver patch', () => {
    expect(suggestNextVersion('1.0.0')).toBe('1.0.1');
    expect(suggestNextVersion('2.3.9')).toBe('2.3.10');
  });

  it('bumps major.minor to patch 0', () => {
    expect(suggestNextVersion('1.2')).toBe('1.3.0');
  });

  it('appends -next for non-semver', () => {
    expect(suggestNextVersion('1-python')).toBe('1-python-next');
  });
});

describe('prefillFromSource', () => {
  const base: SourceDetail = {
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'agent',
    name: 'demo',
    version: '1.0.0',
    runtime: 'nodejs',
    entrypoint: 'main:factory',
    function: null,
    config: { timeout_seconds: 30 },
    status: 'active',
  };

  it('copies meta and bumps version; clears upload fields', () => {
    const got = prefillFromSource(base);
    expect(got.form.kind).toBe('agent');
    expect(got.form.name).toBe('demo');
    expect(got.form.version).toBe('1.0.1');
    expect(got.form.runtime).toBe('nodejs');
    expect(got.form.entrypoint).toBe('main:factory');
    expect(got.form.checksum).toBe('');
    expect(got.form.bundle_uri).toBe('');
    expect(got.config).toEqual({ timeout_seconds: 30 });
    expect(got.banner).toContain('agent / demo / 1.0.0');
  });

  it('prefills custom function and drops entrypoint', () => {
    const got = prefillFromSource({
      ...base,
      runtime: 'custom',
      entrypoint: null,
      function: 'aura-agent-invoke-demo',
      version: '1-python',
    });
    expect(got.form.runtime).toBe('custom');
    expect(got.form.function).toBe('aura-agent-invoke-demo');
    expect(got.form.version).toBe('1-python-next');
  });

  it('defaults missing agent entrypoint to aura:createAgent', () => {
    const got = prefillFromSource({
      ...base,
      entrypoint: null,
    });
    expect(got.form.entrypoint).toBe('aura:createAgent');
  });

  it('defaults missing mcp entrypoint to main:factory', () => {
    const got = prefillFromSource({
      ...base,
      kind: 'mcp',
      entrypoint: undefined,
    });
    expect(got.form.entrypoint).toBe('main:factory');
  });
});
