/** CreateAgent form fingerprint — dirty → new ephemeral version (DESIGN.md). */

export type CreateAgentFormSlice = {
  goal: string;
  instructions: string;
  temperature: number;
  tools: string[];
  visibility: string;
  /** MCP version id → my overlay id (attached to cfg.tools[]). */
  overlays?: Record<string, string>;
};

export function createAgentFormFingerprint(f: CreateAgentFormSlice): string {
  const tools = [...f.tools].map((t) => t.trim()).filter(Boolean).sort();
  return JSON.stringify({
    goal: f.goal.trim(),
    instructions: f.instructions.trim(),
    temperature: Number(f.temperature),
    tools,
    visibility: f.visibility,
    overlays: Object.entries(f.overlays ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  });
}

type McpToolIdentity = { name: string; version: string };

/** Builder selection key: `name@version` — two versions of one server stay distinct cards. */
export function mcpToolKey(t: McpToolIdentity): string {
  return `${t.name}@${t.version}`;
}

/** Checked by exact `name@version`, or by a legacy bare name from older configs. */
export function isMcpToolSelected(sel: string[], t: McpToolIdentity): boolean {
  return sel.includes(mcpToolKey(t)) || sel.includes(t.name);
}

/** Toggle one version; picking it drops any other version of the same server. */
export function toggleMcpToolKey(sel: string[], t: McpToolIdentity): string[] {
  const key = mcpToolKey(t);
  const others = sel.filter((k) => k !== t.name && !k.startsWith(`${t.name}@`));
  return sel.includes(key) ? others : [...others, key];
}

/** cfg.tools entries: `{server, version}` refs (current) or bare names (legacy). */
function toolKeys(raw: unknown[]): string[] {
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t === 'string' && t) out.push(t);
    else if (t && typeof t === 'object') {
      const { server, version } = t as { server?: unknown; version?: unknown };
      if (typeof server !== 'string' || !server) continue;
      out.push(
        typeof version === 'string' && version
          ? mcpToolKey({ name: server, version })
          : server,
      );
    }
  }
  return out;
}

export type AgentFormValues = CreateAgentFormSlice & {
  visibility: 'private' | 'group' | 'tenant';
};

/**
 * Prefill the builder from a stored agent `config` (edit mode).
 * `createCreateAgentSource` stores `system_prompt = goal + "\n\n" + instructions`.
 */
export function formFromAgentConfig(
  config: Record<string, unknown> | undefined,
): AgentFormValues {
  const c = config ?? {};
  const goal = typeof c.goal === 'string' ? c.goal : '';
  const prompt = typeof c.system_prompt === 'string' ? c.system_prompt : '';
  const prefix = goal ? `${goal}\n\n` : '';
  const instructions =
    prefix && prompt.startsWith(prefix)
      ? prompt.slice(prefix.length)
      : prompt === goal
        ? ''
        : prompt;
  const t = Number(c.temperature);
  const vis = c.visibility;
  const visibility: AgentFormValues['visibility'] =
    vis === 'group' ? 'group' : vis === 'tenant' || vis === 'public' ? 'tenant' : 'private';
  return {
    goal,
    instructions,
    temperature: Number.isFinite(t) && c.temperature != null ? t : 1,
    tools: Array.isArray(c.tools) ? toolKeys(c.tools) : [],
    visibility,
  };
}

/** cfg.tools[] from the selected MCP cards; attaches my overlay id when I have one for that version. */
export function buildToolRefs(
  options: { id: string; name: string; version: string }[],
  selection: string[],
  overlayIds: Record<string, string>,
): { server: string; version: string; overlay_id?: string }[] {
  return options
    .filter((m) => isMcpToolSelected(selection, m))
    .map((m) => ({
      server: m.name,
      version: m.version,
      ...(overlayIds[m.id] ? { overlay_id: overlayIds[m.id] } : {}),
    }));
}
