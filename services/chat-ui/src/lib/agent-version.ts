import { agentIcon, type AgentIcon } from '@/lib/agent-icon';
import { retireOwnedAgent } from '@/lib/self-service';
import {
  activateSource,
  createReplacementSource,
  listActiveAgents,
  type AgentSource,
  type ListAgentsOpts,
} from '@/lib/sources';

/**
 * Version to invoke for a stored (agent, version) pair — e.g. a past conversation from the sidebar.
 * When that exact version is no longer active (retired after a new version was published), use the
 * active version with the same name instead of letting the Gateway answer 404. `agents` comes from
 * control-admin ordered `name, created_at DESC`, so the first same-name match is the newest;
 * a published version wins over a leftover draft.
 * Returns the stored version unchanged when it is active, when no same-name agent is listed, or
 * while the list is still empty (not loaded yet).
 */
export function activeAgentVersion(agents: AgentSource[], name: string, version: string): string {
  if (!name || agents.length === 0) return version;
  if (agents.some((a) => a.name === name && a.version === version)) return version;
  const same = agents.filter((a) => a.name === name);
  const heir = same.find((a) => a.replacedVersions?.includes(version));
  if (heir) return heir.version;
  const next = same.find((a) => !a.ephemeral) ?? same[0];
  return next ? next.version : version;
}

/**
 * The version to send to now: another user may have replaced it since this page loaded the list.
 * `agents` is null when the list could not be read; the known list decides then.
 */
export async function latestAgentVersion(
  opts: ListAgentsOpts & { agents: AgentSource[]; name: string; version: string },
): Promise<{ version: string; agents: AgentSource[] | null }> {
  const { agents, name, version, ...auth } = opts;
  try {
    const fresh = collapseReplacedAgents(await listActiveAgents({ ...auth, includeEphemeral: true }));
    return { version: activeAgentVersion(fresh, name, version), agents: fresh };
  } catch {
    return { version: activeAgentVersion(agents, name, version), agents: null };
  }
}

export function sameLineage(a: AgentSource, b: AgentSource): boolean {
  return a.name === b.name && a.catalog === b.catalog && a.ownerPrincipalId === b.ownerPrincipalId;
}

/**
 * One card per agent after an icon change: drop still-active versions that a listed version
 * replaced, and remember them on that version (`replacedIds`).
 */
export function collapseReplacedAgents(agents: AgentSource[]): AgentSource[] {
  const hidden = new Set<string>();
  const out = agents.map((a) => {
    if (!a.replaces?.length) return a;
    const old = agents.filter((o) => o.id !== a.id && a.replaces!.includes(o.id) && sameLineage(a, o));
    for (const o of old) hidden.add(o.id);
    return { ...a, replacedIds: old.map((o) => o.id) };
  });
  return out.filter((a) => !hidden.has(a.id));
}

/** Whether the server can carry this published agent to a new version unchanged. */
export function canReplaceAgentIcon(a: AgentSource): boolean {
  return (
    a.entrypoint === 'aura:createAgent' &&
    a.runtime !== 'custom' &&
    !a.ephemeral &&
    a.visibility !== 'global' &&
    !a.hasBundleExtras
  );
}

/** Icon change after publishing — deploy/docs/chat-self-service.md «게시 후 아이콘 변경». */
export async function replaceAgentIcon(
  opts: ListAgentsOpts & { principalId: string; agent: AgentSource; icon: string },
): Promise<{ ok: true; agent: AgentSource } | { ok: false; error: string }> {
  const { agent, icon, ...auth } = opts;
  const created = await createReplacementSource({
    ...auth,
    agent,
    icon,
    version: `0.0.1-${Date.now().toString(36)}`,
  });
  if (!created.ok) return created;
  const act = await activateSource({ ...auth, sourceId: created.source.id });
  if (!act.ok) return { ok: false, error: act.error || 'activate_failed' };
  // A version that cannot be retired (e.g. `source_in_use`) stays hidden behind the new one.
  for (const sourceId of [agent.id, ...(agent.replacedIds ?? [])]) {
    await retireOwnedAgent({ ...auth, sourceId, reason: 'icon_changed' });
  }
  return {
    ok: true,
    agent: { ...agent, ...created.source, status: 'active', icon, replacedIds: [] },
  };
}

/** History rows show the icon of the version they would continue on. */
export function agentIconForHistory(agents: AgentSource[]): (name: string, version: string) => AgentIcon {
  return (name, version) => {
    const v = activeAgentVersion(agents, name, version);
    const hit = agents.find((a) => a.name === name && a.version === v);
    return hit ? agentIcon(hit) : 'default';
  };
}
