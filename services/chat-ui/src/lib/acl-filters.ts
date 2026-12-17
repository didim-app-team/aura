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
  description?: string;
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

export type GallerySortId = 'registered' | 'name' | 'favorite';

type Registered = { createdAt?: number };

/**
 * 등록순: oldest `createdAt` first. Rows without it keep their API order after the dated ones
 * (the list API itself orders by kind, name, created_at DESC — not registration order).
 */
function byRegistered<T extends Registered>(rows: T[]): T[] {
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const ta = a.r.createdAt ?? Infinity;
      const tb = b.r.createdAt ?? Infinity;
      return ta - tb || a.i - b.i;
    })
    .map((x) => x.r);
}

/** Gallery hero agent: the first registered one (same rule as 등록순). */
export function firstRegisteredAgent<T extends Registered>(agents: T[]): T | undefined {
  return byRegistered(agents)[0];
}

/** Gallery order: 등록순 (oldest first) · ko name · favorites first (stable). */
export function sortAgents<T extends { id: string; name: string } & Registered>(
  agents: T[],
  sort: GallerySortId,
  favorites: Set<string>,
): T[] {
  const rows = [...agents];
  if (sort === 'name') {
    return rows.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  }
  if (sort === 'favorite') {
    return rows
      .map((r, i) => ({ r, i, f: favorites.has(r.id) ? 0 : 1 }))
      .sort((a, b) => a.f - b.f || a.i - b.i)
      .map((x) => x.r);
  }
  return byRegistered(rows);
}

/** Builder "권한 미리보기" copy for an owner-settable visibility. */
export function visibilityPreview(v: 'private' | 'group' | 'tenant'): string {
  if (v === 'group') return '소속 그룹 구성원이 볼 수 있습니다.';
  if (v === 'tenant') return '같은 테넌트의 모든 사용자가 볼 수 있습니다.';
  return '나만 볼 수 있습니다.';
}
