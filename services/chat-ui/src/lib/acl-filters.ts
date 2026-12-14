/** Gallery ACL filter helpers (chat-identity-acl.md). */

export type Visibility = 'private' | 'group' | 'tenant' | 'global';

export type GalleryFilterId =
  | 'all'
  | 'tenant'
  | 'group'
  | 'mine'
  | 'platform'
  | 'draft';

/** Wire/legacy `public` → `tenant`. */
export function normalizeVisibility(v: unknown): Visibility | undefined {
  if (v === 'public' || v === 'tenant') return 'tenant';
  if (v === 'group' || v === 'private' || v === 'global') return v;
  return undefined;
}

export type GalleryAgent = {
  id: string;
  name: string;
  version: string;
  ephemeral?: boolean;
  visibility?: Visibility | 'public';
  ownerPrincipalId?: string;
  favorite?: boolean;
  goal?: string;
  catalog?: 'tenant' | 'platform';
};

export function matchesGalleryFilter(
  agent: GalleryAgent,
  filter: GalleryFilterId,
  principalId: string,
): boolean {
  const vis = normalizeVisibility(agent.visibility) ?? 'tenant';
  switch (filter) {
    case 'all':
      return !agent.ephemeral;
    case 'tenant':
      return !agent.ephemeral && vis === 'tenant' && agent.catalog !== 'platform';
    case 'group':
      return !agent.ephemeral && vis === 'group';
    case 'mine':
      return (
        Boolean(principalId) &&
        agent.ownerPrincipalId === principalId &&
        !agent.ephemeral
      );
    case 'platform':
      return !agent.ephemeral && (agent.catalog === 'platform' || vis === 'global');
    case 'draft':
      return Boolean(agent.ephemeral);
    default:
      return true;
  }
}

export function filterAgents(
  agents: GalleryAgent[],
  filter: GalleryFilterId,
  principalId: string,
  search: string,
): GalleryAgent[] {
  const needle = search.trim().toLowerCase();
  return agents.filter((a) => {
    if (!matchesGalleryFilter(a, filter, principalId)) return false;
    if (!needle) return true;
    return (
      a.name.toLowerCase().includes(needle) ||
      a.version.toLowerCase().includes(needle) ||
      (a.goal ?? '').toLowerCase().includes(needle)
    );
  });
}
