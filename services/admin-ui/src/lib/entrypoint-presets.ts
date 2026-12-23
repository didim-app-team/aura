/** Bundles form entrypoint presets (platform marker vs bundle factory vs custom path:attr). */

export const ENTRYPOINT_CREATE_AGENT = 'aura:createAgent';
export const ENTRYPOINT_A2A = 'aura:a2a';
export const ENTRYPOINT_STREAMABLE_HTTP = 'aura:streamableHttp';
export const ENTRYPOINT_MAIN_FACTORY = 'main:factory';
/** Sentinel for the Custom option in the selector — not submitted as entrypoint. */
export const ENTRYPOINT_CUSTOM = '__custom__';

export type SourceKind = 'agent' | 'mcp';

export type EntrypointPreset = {
  value: string;
  label: string;
};

export function defaultEntrypoint(kind: SourceKind): string {
  return kind === 'agent' ? ENTRYPOINT_CREATE_AGENT : ENTRYPOINT_MAIN_FACTORY;
}

export function entrypointPresets(kind: SourceKind): EntrypointPreset[] {
  if (kind === 'agent') {
    return [
      {
        value: ENTRYPOINT_CREATE_AGENT,
        label: 'aura:createAgent (platform LLM)',
      },
      {
        value: ENTRYPOINT_A2A,
        label: 'aura:a2a (external A2A agent)',
      },
      {
        value: ENTRYPOINT_MAIN_FACTORY,
        label: 'main:factory (bundle runTurn)',
      },
      { value: ENTRYPOINT_CUSTOM, label: 'Custom (path:attr)' },
    ];
  }
  return [
    {
      value: ENTRYPOINT_STREAMABLE_HTTP,
      label: 'aura:streamableHttp (external MCP HTTP)',
    },
    {
      value: ENTRYPOINT_MAIN_FACTORY,
      label: 'main:factory (bundle factory)',
    },
    { value: ENTRYPOINT_CUSTOM, label: 'Custom (path:attr)' },
  ];
}

/** Which selector option matches the current entrypoint string. */
export function entrypointMode(entrypoint: string, kind: SourceKind): string {
  const ep = (entrypoint || '').trim();
  if (kind === 'agent' && ep === ENTRYPOINT_CREATE_AGENT) {
    return ENTRYPOINT_CREATE_AGENT;
  }
  if (kind === 'agent' && ep === ENTRYPOINT_A2A) {
    return ENTRYPOINT_A2A;
  }
  if (kind === 'mcp' && ep === ENTRYPOINT_STREAMABLE_HTTP) {
    return ENTRYPOINT_STREAMABLE_HTTP;
  }
  if (ep === ENTRYPOINT_MAIN_FACTORY) return ENTRYPOINT_MAIN_FACTORY;
  return ENTRYPOINT_CUSTOM;
}

/** When kind changes, drop markers the other kind cannot use. */
export function normalizeEntrypointForKind(
  entrypoint: string,
  kind: SourceKind
): string {
  const ep = (entrypoint || '').trim();
  if (kind === 'mcp' && ep === ENTRYPOINT_CREATE_AGENT) {
    return ENTRYPOINT_MAIN_FACTORY;
  }
  if (kind === 'agent' && ep === ENTRYPOINT_STREAMABLE_HTTP) {
    return ENTRYPOINT_CREATE_AGENT;
  }
  if (kind === 'mcp' && ep === ENTRYPOINT_A2A) {
    return ENTRYPOINT_MAIN_FACTORY;
  }
  if (!ep) return defaultEntrypoint(kind);
  return ep;
}
