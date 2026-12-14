/** Chat self-service client (chat-self-service.md). */
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';

type Opts = {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  base?: string;
  fetchImpl?: typeof fetch;
};

export type MePrincipal = {
  principalId: string;
  displayName: string;
  email?: string | null;
};

export type MyGroup = { id: string; name: string };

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

export async function fetchMe(opts: Opts): Promise<MePrincipal | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root(opts.base)}/me`, {
      headers: headers(opts),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      principal?: {
        principal_id?: string;
        display_name?: string;
        email?: string | null;
      };
    };
    const p = body.principal;
    if (!p?.principal_id) return null;
    return {
      principalId: String(p.principal_id),
      displayName: String(p.display_name ?? p.principal_id),
      email: p.email ?? null,
    };
  } catch {
    return null;
  }
}

export async function patchMeDisplayName(
  opts: Opts & { displayName: string },
): Promise<MePrincipal | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root(opts.base)}/me`, {
      method: 'PATCH',
      headers: {
        ...headers(opts),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ display_name: opts.displayName }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      principal?: {
        principal_id?: string;
        display_name?: string;
        email?: string | null;
      };
    };
    const p = body.principal;
    if (!p?.principal_id) return null;
    return {
      principalId: String(p.principal_id),
      displayName: String(p.display_name ?? p.principal_id),
      email: p.email ?? null,
    };
  } catch {
    return null;
  }
}

export async function listMyGroups(opts: Opts): Promise<MyGroup[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root(opts.base)}/me/groups`, {
      headers: headers(opts),
    });
    if (!res.ok) throw await apiErrorFromHttp(res);
    const body = (await res.json()) as {
      groups?: Array<{ id?: string; name?: string }>;
    };
    return (Array.isArray(body.groups) ? body.groups : [])
      .filter((g) => typeof g.id === 'string' && typeof g.name === 'string')
      .map((g) => ({ id: String(g.id), name: String(g.name) }));
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
}

export async function setAgentVisibility(
  opts: Opts & {
    sourceId: string;
    visibility: 'private' | 'group' | 'tenant' | 'public';
    groupId?: string;
  },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/sources/${encodeURIComponent(opts.sourceId)}/visibility`,
      {
        method: 'PUT',
        headers: {
          ...headers(opts),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          visibility: opts.visibility,
          group_id: opts.groupId,
        }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function retireOwnedAgent(
  opts: Opts & { sourceId: string; reason?: string },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/sources/${encodeURIComponent(opts.sourceId)}/retire`,
      {
        method: 'POST',
        headers: {
          ...headers(opts),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          reason: opts.reason || 'self_service_retire',
        }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** Clear lab settings + JWT session and navigate to login/oauth path. */
export function logoutChat(opts?: { authPath?: string }): void {
  try {
    localStorage.removeItem('aura.chat.settings');
    localStorage.removeItem('aura.chat.session');
  } catch {
    /* ignore */
  }
  const path = opts?.authPath ?? '/chat/';
  if (typeof window !== 'undefined') {
    window.location.assign(path);
  }
}
