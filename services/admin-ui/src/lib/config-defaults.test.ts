import { describe, expect, it } from 'vitest';
import { entriesFromConfig, type ConfigEntry } from './config-entries';
import {
  DEFAULT_CREATE_AGENT_CONFIG,
  isConfigEntriesBlank,
  shouldSeedCreateAgentConfig,
} from './config-defaults';

describe('config-defaults', () => {
  it('ships platform createAgent keys including model', () => {
    expect(DEFAULT_CREATE_AGENT_CONFIG.model).toBe('aura-default');
    expect(DEFAULT_CREATE_AGENT_CONFIG.system_prompt).toContain('research agent');
    expect(Array.isArray(DEFAULT_CREATE_AGENT_CONFIG.tools)).toBe(true);
    expect(DEFAULT_CREATE_AGENT_CONFIG.tools).toHaveLength(2);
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
});
