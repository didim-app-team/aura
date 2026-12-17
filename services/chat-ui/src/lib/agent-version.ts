import type { AgentSource } from '@/lib/sources';

/**
 * Version to invoke for a stored (agent, version) pair — e.g. a past conversation from the sidebar.
 * When that exact version is no longer active (retired after a new version was published), use the
 * active version with the same name instead of letting the Gateway answer 404. `agents` comes from
 * control-admin ordered `name, created_at DESC`, so the first same-name match is the newest.
 * Returns the stored version unchanged when it is active, when no same-name agent is listed, or
 * while the list is still empty (not loaded yet).
 */
export function activeAgentVersion(agents: AgentSource[], name: string, version: string): string {
  if (!name || agents.length === 0) return version;
  if (agents.some((a) => a.name === name && a.version === version)) return version;
  const same = agents.find((a) => a.name === name);
  return same ? same.version : version;
}
