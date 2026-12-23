import { describe, expect, it } from 'vitest';
import {
  ENTRYPOINT_A2A,
  ENTRYPOINT_CREATE_AGENT,
  ENTRYPOINT_CUSTOM,
  ENTRYPOINT_MAIN_FACTORY,
  ENTRYPOINT_STREAMABLE_HTTP,
  defaultEntrypoint,
  entrypointMode,
  entrypointPresets,
  normalizeEntrypointForKind,
} from './entrypoint-presets';

describe('entrypoint-presets', () => {
  it('defaults agent to aura:createAgent and mcp to main:factory', () => {
    expect(defaultEntrypoint('agent')).toBe(ENTRYPOINT_CREATE_AGENT);
    expect(defaultEntrypoint('mcp')).toBe(ENTRYPOINT_MAIN_FACTORY);
  });

  it('lists agent presets including createAgent and custom', () => {
    const values = entrypointPresets('agent').map((p) => p.value);
    expect(values).toEqual([
      ENTRYPOINT_CREATE_AGENT,
      ENTRYPOINT_A2A,
      ENTRYPOINT_MAIN_FACTORY,
      ENTRYPOINT_CUSTOM,
    ]);
  });

  it('lists mcp presets including streamableHttp before factory', () => {
    const values = entrypointPresets('mcp').map((p) => p.value);
    expect(values).toEqual([
      ENTRYPOINT_STREAMABLE_HTTP,
      ENTRYPOINT_MAIN_FACTORY,
      ENTRYPOINT_CUSTOM,
    ]);
  });

  it('maps known values to preset mode and others to custom', () => {
    expect(entrypointMode('aura:createAgent', 'agent')).toBe(ENTRYPOINT_CREATE_AGENT);
    expect(entrypointMode('aura:a2a', 'agent')).toBe(ENTRYPOINT_A2A);
    expect(entrypointMode('aura:a2a', 'mcp')).toBe(ENTRYPOINT_CUSTOM);
    expect(entrypointMode('aura:streamableHttp', 'mcp')).toBe(
      ENTRYPOINT_STREAMABLE_HTTP
    );
    expect(entrypointMode('main:factory', 'mcp')).toBe(ENTRYPOINT_MAIN_FACTORY);
    expect(entrypointMode('lib/agent:factory', 'agent')).toBe(ENTRYPOINT_CUSTOM);
    expect(entrypointMode('aura:createAgent', 'mcp')).toBe(ENTRYPOINT_CUSTOM);
    expect(entrypointMode('aura:streamableHttp', 'agent')).toBe(ENTRYPOINT_CUSTOM);
  });

  it('normalizes platform markers when kind flips', () => {
    expect(normalizeEntrypointForKind('aura:createAgent', 'mcp')).toBe(
      ENTRYPOINT_MAIN_FACTORY
    );
    expect(normalizeEntrypointForKind('aura:streamableHttp', 'agent')).toBe(
      ENTRYPOINT_CREATE_AGENT
    );
    expect(normalizeEntrypointForKind('aura:a2a', 'mcp')).toBe(
      ENTRYPOINT_MAIN_FACTORY
    );
    expect(normalizeEntrypointForKind('lib/x:y', 'mcp')).toBe('lib/x:y');
    expect(normalizeEntrypointForKind('main:factory', 'agent')).toBe('main:factory');
  });
});
