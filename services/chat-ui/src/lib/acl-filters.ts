/** Gallery ACL filter helpers (chat-identity-acl.md). */

export type Visibility = 'public' | 'group' | 'private';

export type GalleryFilterId =
  | 'all'
  | 'public'
  | 'group'
  | 'mine'
  | 'draft';

export type GalleryAgent = {
  id: string;
  name: string;
  version: string;
  ephemeral?: boolean;
  visibility?: Visibility;
  ownerPrincipalId?: string;
  favorite?: boolean;
  goal?: string;
};

export function matchesGalleryFilter(
  agent: GalleryAgent,
  filter: GalleryFilterId,
  principalId: string,
): boolean {
  switch (filter) {
    case 'all':
      return !agent.ephemeral;
    case 'public':
      return !agent.ephemeral && (agent.visibility ?? 'public') === 'public';
    case 'group':
      return !agent.ephemeral && agent.visibility === 'group';
    case 'mine':
      return (
        Boolean(principalId) &&
        agent.ownerPrincipalId === principalId &&
        !agent.ephemeral
      );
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
