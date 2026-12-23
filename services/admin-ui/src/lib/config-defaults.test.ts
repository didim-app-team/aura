import { describe, expect, it } from 'vitest';
import { entriesFromConfig, type ConfigEntry } from './config-entries';
import {
  DEFAULT_A2A_CONFIG,
  DEFAULT_CREATE_AGENT_CONFIG,
  DEFAULT_STREAMABLE_HTTP_CONFIG,
  isConfigEntriesBlank,
  shouldSeedA2aConfig,
  shouldSeedCreateAgentConfig,
  shouldSeedStreamableHttpConfig,
} from './config-defaults';

describe('config-defaults', () => {
  it('ships platform createAgent keys including model', () => {
    expect(DEFAULT_CREATE_AGENT_CONFIG.model).toBe('aura-default');
    expect(DEFAULT_CREATE_AGENT_CONFIG.system_prompt).toContain('research agent');
    expect(Array.isArray(DEFAULT_CREATE_AGENT_CONFIG.tools)).toBe(true);
    expect(DEFAULT_CREATE_AGENT_CONFIG.tools).toHaveLength(2);
  });

  it('ships a2a empty endpoint and default protocol', () => {
    expect(DEFAULT_A2A_CONFIG.a2a_endpoint).toBe('');
    expect(DEFAULT_A2A_CONFIG.a2a_protocol_version).toBe('1.0');
    expect(DEFAULT_A2A_CONFIG.a2a_streaming).toBe(true);
  });

  it('ships streamableHttp transport and empty mcp_endpoint', () => {
    expect(DEFAULT_STREAMABLE_HTTP_CONFIG.transport).toBe('streamable_http');
    expect(DEFAULT_STREAMABLE_HTTP_CONFIG.mcp_endpoint).toBe('');
    expect(DEFAULT_STREAMABLE_HTTP_CONFIG.mcp_protocol_version).toBe('2025-06-18');
  });

  it('treats empty or blank rows as blank', () => {
    expect(isConfigEntriesBlank([])).toBe(true);
    expect(isConfigEntriesBlank([{ key: '', value: '' }])).toBe(true);
    expect(isConfigEntriesBlank([{ key: 'model', value: 'aura-default' }])).toBe(
      false
    );
  });

  it('seeds only for agent createAgent when blank', () => {
    const blank: ConfigEntry[] = [{ key: '', value: '' }];
    expect(
      shouldSeedCreateAgentConfig({
        kind: 'agent',
        entrypoint: 'aura:createAgent',
        entries: blank,
      })
    ).toBe(true);
    expect(
      shouldSeedCreateAgentConfig({
        kind: 'agent',
        entrypoint: 'main:factory',
        entries: blank,
      })
    ).toBe(false);
    expect(
      shouldSeedCreateAgentConfig({
        kind: 'mcp',
        entrypoint: 'main:factory',
        entries: blank,
      })
    ).toBe(false);
    expect(
      shouldSeedCreateAgentConfig({
        kind: 'agent',
        entrypoint: 'aura:createAgent',
        entries: entriesFromConfig({ model: 'x' }),
      })
    ).toBe(false);
  });

  it('seeds only for agent a2a when blank', () => {
    const blank: ConfigEntry[] = [{ key: '', value: '' }];
    expect(
      shouldSeedA2aConfig({
        kind: 'agent',
        entrypoint: 'aura:a2a',
        entries: blank,
      })
    ).toBe(true);
    expect(
      shouldSeedA2aConfig({
        kind: 'mcp',
        entrypoint: 'aura:a2a',
        entries: blank,
      })
    ).toBe(false);
  });

  it('seeds only for mcp streamableHttp when blank', () => {
    const blank: ConfigEntry[] = [{ key: '', value: '' }];
    expect(
      shouldSeedStreamableHttpConfig({
        kind: 'mcp',
        entrypoint: 'aura:streamableHttp',
        entries: blank,
      })
    ).toBe(true);
    expect(
      shouldSeedStreamableHttpConfig({
        kind: 'mcp',
        entrypoint: 'main:factory',
        entries: blank,
      })
    ).toBe(false);
    expect(
      shouldSeedStreamableHttpConfig({
        kind: 'agent',
        entrypoint: 'aura:streamableHttp',
        entries: blank,
      })
    ).toBe(false);
    expect(
      shouldSeedStreamableHttpConfig({
        kind: 'mcp',
        entrypoint: 'aura:streamableHttp',
        entries: entriesFromConfig({ mcp_endpoint: 'https://x/mcp' }),
      })
    ).toBe(false);
  });
});
