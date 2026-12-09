/** Client for memory chat_history catalog (chat-history-memory.md). */
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';

export type ChatHistoryItem = {
  sessionId: string;
  title: string;
  summary: string;
  agentName: string;
  agentVersion: string;
  updatedAt?: string;
};

export type HydrateResult = {
  sessionId: string;
  summary: string;
  recentTurns: string[];
};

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

/** List sessions — HTTP errors throw ApiError; empty [] only on 200. */
export async function listChatHistory(opts: Opts): Promise<ChatHistoryItem[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${root(opts.base)}/chat/sessions`, {
      headers: headers(opts),
    });
    if (!res.ok) throw await apiErrorFromHttp(res);
    const body = (await res.json()) as {
      sessions?: Array<Record<string, unknown>>;
    };
    const rows = Array.isArray(body.sessions) ? body.sessions : [];
    return rows
      .filter((r) => typeof r.session_id === 'string')
      .map((r) => ({
        sessionId: String(r.session_id),
        title: String(r.title ?? ''),
        summary: String(r.summary ?? ''),
        agentName: String(r.agent_name ?? ''),
        agentVersion: String(r.agent_version ?? ''),
        updatedAt: r.updated_at ? String(r.updated_at) : undefined,
      }));
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
}

export async function renameChatHistory(
  opts: Opts & { sessionId: string; title: string },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/chat/sessions/${encodeURIComponent(opts.sessionId)}`,
      {
        method: 'PATCH',
        headers: {
          ...headers(opts),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: opts.title }),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function hideChatHistory(
  opts: Opts & { sessionId: string },
): Promise<boolean> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/chat/sessions/${encodeURIComponent(opts.sessionId)}`,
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

export async function hydrateChatHistory(
  opts: Opts & { sessionId: string },
): Promise<HydrateResult | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/chat/sessions/${encodeURIComponent(opts.sessionId)}/hydrate`,
      { headers: headers(opts) },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    return {
      sessionId: String(body.session_id ?? opts.sessionId),
      summary: String(body.summary ?? ''),
      recentTurns: Array.isArray(body.recent_turns)
        ? body.recent_turns.map(String)
        : [],
    };
  } catch {
    return null;
  }
}
