/** CreateAgent form fingerprint — dirty → new ephemeral version (DESIGN.md). */

export type CreateAgentFormSlice = {
  goal: string;
  instructions: string;
  temperature: number;
  tools: string[];
  visibility: string;
};

export function createAgentFormFingerprint(f: CreateAgentFormSlice): string {
  const tools = [...f.tools].map((t) => t.trim()).filter(Boolean).sort();
  return JSON.stringify({
    goal: f.goal.trim(),
    instructions: f.instructions.trim(),
    temperature: Number(f.temperature),
    tools,
    visibility: f.visibility,
  });
}

/** cfg.tools entries: `{server, version}` refs (current) or bare names (legacy). */
function toolNames(raw: unknown[]): string[] {
  const out: string[] = [];
  for (const t of raw) {
    if (typeof t === 'string' && t) out.push(t);
    else if (t && typeof t === 'object') {
      const server = (t as { server?: unknown }).server;
      if (typeof server === 'string' && server) out.push(server);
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
    tools: Array.isArray(c.tools) ? toolNames(c.tools) : [],
    visibility,
  };
}
