import type { ConfigEntry } from './config-entries';
import {
  ENTRYPOINT_A2A,
  ENTRYPOINT_CREATE_AGENT,
  ENTRYPOINT_STREAMABLE_HTTP,
} from './entrypoint-presets';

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

/**
 * Platform `aura:streamableHttp` cfg seed — fill `mcp_endpoint` before register.
 * Shared `aura-mcp-invoke-rpc` opens Streamable HTTP; no zip / Garage.
 */
export const DEFAULT_STREAMABLE_HTTP_CONFIG: {
  transport: 'streamable_http';
  mcp_endpoint: string;
  mcp_protocol_version: string;
} = {
  transport: 'streamable_http',
  mcp_endpoint: '',
  mcp_protocol_version: '2025-06-18',
};

/**
 * Platform `aura:a2a` cfg seed — fill `a2a_endpoint` (or discover from Agent Card).
 * Shared `agent_invoke` opens JSON-RPC; no zip / Garage.
 */
export const DEFAULT_A2A_CONFIG: {
  a2a_endpoint: string;
  a2a_card_url: string;
  a2a_streaming: boolean;
  a2a_protocol_version: string;
} = {
  a2a_endpoint: '',
  a2a_card_url: '',
  a2a_streaming: true,
  a2a_protocol_version: '1.0',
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

/** Seed only for blank Config on agent + aura:a2a. */
export function shouldSeedA2aConfig(opts: {
  kind: 'agent' | 'mcp';
  entrypoint: string;
  entries: ConfigEntry[];
}): boolean {
  return (
    opts.kind === 'agent' &&
    opts.entrypoint === ENTRYPOINT_A2A &&
    isConfigEntriesBlank(opts.entries)
  );
}

/** Seed only for blank Config on mcp + aura:streamableHttp. */
export function shouldSeedStreamableHttpConfig(opts: {
  kind: 'agent' | 'mcp';
  entrypoint: string;
  entries: ConfigEntry[];
}): boolean {
  return (
    opts.kind === 'mcp' &&
    opts.entrypoint === ENTRYPOINT_STREAMABLE_HTTP &&
    isConfigEntriesBlank(opts.entries)
  );
}
