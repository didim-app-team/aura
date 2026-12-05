import { describe, expect, it } from 'vitest';
import {
  ENTRYPOINT_CREATE_AGENT,
  ENTRYPOINT_CUSTOM,
  ENTRYPOINT_MAIN_FACTORY,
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
      ENTRYPOINT_MAIN_FACTORY,
      ENTRYPOINT_CUSTOM,
    ]);
  });

  it('omits createAgent for mcp presets', () => {
    const values = entrypointPresets('mcp').map((p) => p.value);
    expect(values).toEqual([ENTRYPOINT_MAIN_FACTORY, ENTRYPOINT_CUSTOM]);
  });

  it('maps known values to preset mode and others to custom', () => {
    expect(entrypointMode('aura:createAgent', 'agent')).toBe(ENTRYPOINT_CREATE_AGENT);
    expect(entrypointMode('main:factory', 'mcp')).toBe(ENTRYPOINT_MAIN_FACTORY);
    expect(entrypointMode('lib/agent:factory', 'agent')).toBe(ENTRYPOINT_CUSTOM);
    expect(entrypointMode('aura:createAgent', 'mcp')).toBe(ENTRYPOINT_CUSTOM);
  });

  it('normalizes createAgent away when kind becomes mcp', () => {
    expect(normalizeEntrypointForKind('aura:createAgent', 'mcp')).toBe(
      ENTRYPOINT_MAIN_FACTORY
    );
    expect(normalizeEntrypointForKind('lib/x:y', 'mcp')).toBe('lib/x:y');
    expect(normalizeEntrypointForKind('main:factory', 'agent')).toBe('main:factory');
  });
});
