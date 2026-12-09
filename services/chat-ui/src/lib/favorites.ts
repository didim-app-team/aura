/** Client for control_favorites SoR (chat-favorites.md). */
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';

type Opts = {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  base?: string;
  fetchImpl?: typeof fetch;
};

function headers(opts: Opts): Record<string, string> {
  return {
    'x-aura-tenant-id': opts.tenantId,
    'x-aura-principal-id': opts.principalId,
    ...(opts.adminBearer ? { authorization: `Bearer ${opts.adminBearer}` } : {}),
  };
}

function root(base?: string): string {
  return (base ?? '/v1').replace(/\/$/, '');
}

/** List favorite source_meta ids — HTTP errors throw ApiError. */
export async function listFavorites(opts: Opts): Promise<Set<string>> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root(opts.base)}/favorites`, {
      headers: headers(opts),
    });
    if (!res.ok) throw await apiErrorFromHttp(res);
    const body = (await res.json()) as {
      favorites?: Array<{ source_meta_id?: string }>;
    };
    const rows = Array.isArray(body.favorites) ? body.favorites : [];
    return new Set(
      rows
        .map((r) => r.source_meta_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    );
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
}

/** Star agent — returns true on success. */
export async function starFavorite(
  opts: Opts & { sourceMetaId: string },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/favorites/${encodeURIComponent(opts.sourceMetaId)}`,
      {
        method: 'PUT',
        headers: headers(opts),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** Unstar agent — returns true on success. */
export async function unstarFavorite(
  opts: Opts & { sourceMetaId: string },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/favorites/${encodeURIComponent(opts.sourceMetaId)}`,
      {
        method: 'DELETE',
        headers: headers(opts),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** Toggle based on current membership. */
export async function toggleFavorite(
  opts: Opts & { sourceMetaId: string; currentlyFavorite: boolean },
): Promise<boolean> {
  if (opts.currentlyFavorite) {
    return unstarFavorite(opts);
  }
  return starFavorite(opts);
}
