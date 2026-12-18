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

/** Agent that still pins the one being retired (`409 source_in_use`). */
export type RetireDependent = {
  name: string;
  version: string;
  display_name: string | null;
};

export type RetireResult =
  | { ok: true }
  | { ok: false; error: string; dependents?: RetireDependent[] };

export async function retireOwnedAgent(
  opts: Opts & { sourceId: string; reason?: string },
): Promise<RetireResult> {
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
    if (res.ok) return { ok: true };
    const body = (await res.json().catch(() => ({}))) as {
      error?: unknown;
      dependents?: unknown;
    };
    const error = typeof body.error === 'string' ? body.error : `retire_failed:${res.status}`;
    if (error === 'source_in_use' && Array.isArray(body.dependents)) {
      const dependents = body.dependents
        .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object')
        .map((d) => ({
          name: String(d.name ?? ''),
          version: String(d.version ?? ''),
          display_name:
            typeof d.display_name === 'string' && d.display_name ? d.display_name : null,
        }));
      return { ok: false, error, dependents };
    }
    return { ok: false, error };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

/** User-facing message for a failed retire (Korean UI copy). */
export function retireErrorMessage(res: RetireResult): string | null {
  if (res.ok) return null;
  if (res.error === 'source_in_use' && res.dependents?.length) {
    const names = res.dependents.map((d) => d.display_name || `${d.name}@${d.version}`);
    return `다른 에이전트가 서브에이전트로 쓰고 있어서 삭제할 수 없어요: ${names.join(', ')}`;
  }
  return '에이전트를 삭제하지 못했습니다.';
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
