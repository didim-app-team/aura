/** Client for memory chat_history catalog (chat-history-memory.md). */
import { hitlStatus } from './tool-approval';
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';
import type { AgUiContentPart } from './ag-ui-client';
import { answerTruncated, toolsUnavailable } from './run-error';
import {
  applyA2uiMessages,
  DEFAULT_A2UI_CATALOG,
  extractA2uiMessages,
  type A2uiCatalog,
} from './a2ui-renderer';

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
  /** Stored turn parts (text · tool-call · a2ui); `[]` for text-only rows. */
  parts: unknown[];
  /** epoch ms (undefined when the server sent no timestamp) */
  createdAt?: number;
  /** Run that produced this turn (server `turn_id` = `turn:<run_id>`). */
  runId?: string;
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
    const text = typeof r.content === 'string' ? r.content : '';
    const parts = Array.isArray(r.parts) ? (r.parts as unknown[]) : [];
    if (!text && parts.length === 0) continue;
    const ms = typeof r.created_at === 'string' ? Date.parse(r.created_at) : NaN;
    const runId =
      typeof r.turn_id === 'string' && r.turn_id.startsWith('turn:')
        ? r.turn_id.slice('turn:'.length)
        : '';
    out.push({
      role: r.role,
      text,
      parts,
      ...(Number.isFinite(ms) ? { createdAt: ms } : {}),
      ...(runId ? { runId } : {}),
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

/** Owner-only: rebuild title/summary from the stored transcript (server LLM). */
export async function resummarizeChatHistory(
  opts: Opts & { sessionId: string },
): Promise<{ ok: true; title: string; summary: string } | { ok: false; error: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(
      `${root(opts.base)}/chat/sessions/${encodeURIComponent(opts.sessionId)}/resummarize`,
      { method: 'POST', headers: headers(opts) },
    );
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { ok: false, error: String(body.error ?? `http_${res.status}`) };
    return { ok: true, title: String(body.title ?? ''), summary: String(body.summary ?? '') };
  } catch {
    return { ok: false, error: 'network' };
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

/**
 * Stored parts → the content parts the live stream would have produced, so a reopened
 * session renders the same bubbles (A2UI replayed through the same catalog filter).
 * Omitted (oversized) parts are skipped; no parts → the plain text.
 */
export function restoredContent(
  text: string,
  parts: unknown[],
  catalog: A2uiCatalog = DEFAULT_A2UI_CATALOG,
): AgUiContentPart[] {
  const out: AgUiContentPart[] = [];
  for (const raw of parts) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    if (p.omitted) continue;
    if (p.type === 'text' && typeof p.text === 'string' && p.text) {
      out.push({ type: 'text', text: p.text });
    } else if (p.type === 'tool-call') {
      out.push({
        type: 'tool-call',
        toolCallId: String(p.toolCallId ?? ''),
        toolName: String(p.toolName ?? 'tool'),
        status: p.status === 'error' ? 'error' : 'complete',
        ...(typeof p.argsText === 'string' && p.argsText ? { argsText: p.argsText } : {}),
        ...(p.result !== undefined ? { result: p.result } : {}),
      });
    } else if (p.type === 'hitl' && hitlStatus(p.decision) !== 'pending') {
      out.push({
        type: 'hitl',
        interruptId: String(p.interruptId ?? ''),
        status: hitlStatus(p.decision),
        tool: `${p.server}.${p.toolName}`,
        argsHash: String(p.argsHash ?? ''),
      });
    } else if (p.type === 'tools-unavailable') {
      out.push(toolsUnavailable(p.servers));
    } else if (p.type === 'answer-truncated') {
      out.push(answerTruncated(p.toolCall));
    } else if (p.type === 'a2ui' && Array.isArray(p.messages)) {
      const surfaces = applyA2uiMessages(extractA2uiMessages(p.messages), catalog);
      if (surfaces.size > 0) out.push({ type: 'a2ui', surfaces: [...surfaces.values()] });
    }
  }
  if (out.length === 0 && text) return [{ type: 'text', text }];
  return out;
}
