/** Client for memory chat_history catalog (chat-history-memory.md). */
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';

export type ChatHistoryItem = {
  sessionId: string;
  title: string;
  summary: string;
  agentName: string;
  agentVersion: string;
  updatedAt?: string;
  /** Shown locally before memory-capture stores the session row. */
  pending?: boolean;
};

const TITLE_MAX = 80;
/** Pending rows older than this are dropped (capture likely failed). */
const PENDING_TTL_MS = 10 * 60 * 1000;

/** Put the session being chatted in at the top right away (new → pending row). */
export function touchChatHistory(
  rows: ChatHistoryItem[],
  t: {
    sessionId: string;
    title: string;
    agentName: string;
    agentVersion: string;
    nowIso: string;
  },
): ChatHistoryItem[] {
  const existing = rows.find((r) => r.sessionId === t.sessionId);
  const rest = rows.filter((r) => r.sessionId !== t.sessionId);
  if (existing) return [{ ...existing, updatedAt: t.nowIso }, ...rest];
  return [
    {
      sessionId: t.sessionId,
      title: t.title.trim().slice(0, TITLE_MAX),
      summary: '',
      agentName: t.agentName,
      agentVersion: t.agentVersion,
      updatedAt: t.nowIso,
      pending: true,
    },
    ...rest,
  ];
}

/** Server list wins; recent pending rows it does not have yet stay on top. */
export function mergeChatHistory(
  server: ChatHistoryItem[],
  local: ChatHistoryItem[],
  nowMs: number,
): ChatHistoryItem[] {
  const ids = new Set(server.map((r) => r.sessionId));
  const pending = local.filter(
    (r) =>
      r.pending &&
      !ids.has(r.sessionId) &&
      nowMs - Date.parse(r.updatedAt ?? '') < PENDING_TTL_MS,
  );
  const ts = (r: ChatHistoryItem) => Date.parse(r.updatedAt ?? '') || 0;
  return [...pending, ...server].sort((a, b) => ts(b) - ts(a));
}

export type HydratedMessage = {
  role: 'user' | 'assistant';
  text: string;
  /** epoch ms (undefined when the server sent no timestamp) */
  createdAt?: number;
};

export type HydrateResult = {
  sessionId: string;
  summary: string;
  recentTurns: string[];
  /** Verbatim transcript, oldest first; empty for sessions stored before it existed. */
  messages: HydratedMessage[];
};

function parseHydratedMessages(raw: unknown): HydratedMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: HydratedMessage[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || (r.role !== 'user' && r.role !== 'assistant')) continue;
    if (typeof r.content !== 'string' || !r.content) continue;
    const ms = typeof r.created_at === 'string' ? Date.parse(r.created_at) : NaN;
    out.push({
      role: r.role,
      text: r.content,
      ...(Number.isFinite(ms) ? { createdAt: ms } : {}),
    });
  }
  return out;
}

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
      messages: parseHydratedMessages(body.messages),
    };
  } catch {
    return null;
  }
}
