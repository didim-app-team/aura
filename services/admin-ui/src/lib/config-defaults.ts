import type { ConfigEntry } from './config-entries';
import { ENTRYPOINT_CREATE_AGENT } from './entrypoint-presets';

/**
 * Platform `aura:createAgent` cfg seed (SoT ≠ scaffold zip).
 * Schema evolves: system_prompt · model · tools · …
 */
export const DEFAULT_CREATE_AGENT_CONFIG: {
  system_prompt: string;
  model: string;
  tools: { server: string; version: string; name: string }[];
} = {
  system_prompt:
    'You are a research agent. Use naver_search and weather tools when helpful.',
  model: 'aura-default',
  tools: [
    { server: 'naver-search', version: '1', name: 'naver_search' },
    { server: 'weather', version: '1', name: 'weather' },
  ],
};

export function isConfigEntriesBlank(entries: ConfigEntry[]): boolean {
  return entries.every((e) => !(e.key || '').trim() && !(e.value || '').trim());
}

/** Seed only for blank Config on agent + aura:createAgent (platform path). */
export function shouldSeedCreateAgentConfig(opts: {
  kind: 'agent' | 'mcp';
  entrypoint: string;
  entries: ConfigEntry[];
}): boolean {
  return (
    opts.kind === 'agent' &&
    opts.entrypoint === ENTRYPOINT_CREATE_AGENT &&
    isConfigEntriesBlank(opts.entries)
  );
}
