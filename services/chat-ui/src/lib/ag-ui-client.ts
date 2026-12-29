/**
 * AG-UI edge client — invoke + SSE (AG-UI events) + POST control uplink.
 */

import {
  applyA2uiMessages,
  extractA2uiMessages,
  type A2uiCatalog,
  type RenderedSurface,
  DEFAULT_A2UI_CATALOG,
} from './a2ui-renderer';
import { readAnswerSources, type AnswerSourcesPart } from './answer-sources';
import { closeRun, answerTruncated, toolsUnavailable } from './run-error';
import { hitlStatus, readToolApproval, type HitlStatus, type ToolApproval } from './tool-approval';

export type AgUiHeaders = {
  /** Login token. The Gateway reads the caller from it; the ids below count only in a lab bypass. */
  token?: string;
  tenantId: string;
  principalId: string;
};

export type AgUiInvokeRequest = {
  agent: string;
  version: string;
  text: string;
  sessionId: string;
  stream?: boolean;
  /** Resume after last seen seq (B+ buffer replay). */
  afterSeq?: number;
  /** Object-store content_ref metas — no inline bytes. */
  attachments?: Array<Record<string, unknown>>;
  messages?: unknown[];
  tools?: unknown[];
  context?: unknown[];
  state?: unknown;
  forwardedProps?: Record<string, unknown>;
};

export type AgUiContentPart =
  | { type: 'text'; text: string; messageId?: string }
  | {
      type: 'tool-call';
      toolCallId: string;
      toolName: string;
      /** `stopped`: the run ended before the result came. */
      status: 'running' | 'complete' | 'error' | 'stopped';
      argsText?: string;
      result?: unknown;
    }
  | {
      type: 'hitl';
      interruptId: string;
      payload?: unknown;
      status?: HitlStatus;
      /** Set when the platform asks before a tool runs; absent for a bundle's own request. */
      approval?: ToolApproval;
      /** `server.tool` and the hash of what ran, once decided. */
      tool?: string;
      argsHash?: string;
    }
  | { type: 'a2ui'; surfaces: RenderedSurface[] }
  | AnswerSourcesPart
  /** Said by the Chat, not by the agent. */
  | { type: 'notice'; tone: 'info' | 'error'; text: string };

export type AgUiUpdate = {
  content: AgUiContentPart[];
  runId: string;
  lastSeq: number;
  state: unknown;
  /** Last update only: an end event · the user stopped it · the stream broke off (the run may go on). */
  end?: 'event' | 'stopped' | 'broken';
};

export type AgUiClientOptions = {
  gatewayBase?: string;
  headers: AgUiHeaders;
  fetchImpl?: typeof fetch;
  a2uiCatalog?: A2uiCatalog;
};

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

export function parseAgUiSseChunk(chunk: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const block of chunk.split(/\n\n+/)) {
    const dataLines = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart());
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    if (!raw || raw === '[DONE]') continue;
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') events.push(parsed);
    } catch {
      /* ignore */
    }
  }
  return events;
}

export function applyAgUiEvent(
  content: AgUiContentPart[],
  event: Record<string, unknown>,
  surfaces: Map<string, RenderedSurface>,
  catalog: A2uiCatalog,
  state: unknown = null,
): {
  content: AgUiContentPart[];
  surfaces: Map<string, RenderedSurface>;
  state: unknown;
  done: boolean;
} {
  const t = String(event.type || '');
  let next = content.slice();
  let nextState = state;
  let done = false;

  if (t === 'TEXT_MESSAGE_START') {
    const messageId = String(event.messageId || '').trim();
    if (
      messageId &&
      !next.some((p) => p.type === 'text' && p.messageId === messageId)
    ) {
      next.push({ type: 'text', text: '', messageId });
    }
  } else if (t === 'TEXT_MESSAGE_CONTENT') {
    const delta = String(event.delta ?? '');
    const messageId = String(event.messageId || '').trim();
    if (messageId) {
      const idx = next.findIndex(
        (p) => p.type === 'text' && p.messageId === messageId,
      );
      if (idx >= 0) {
        const cur = next[idx];
        if (cur.type === 'text') {
          next[idx] = {
            type: 'text',
            text: cur.text + delta,
            messageId,
          };
        }
      } else {
        next.push({ type: 'text', text: delta, messageId });
      }
    } else {
      // legacy frames without messageId: append only to last unscoped text
      const last = next[next.length - 1];
      if (last && last.type === 'text' && !last.messageId) {
        next[next.length - 1] = { type: 'text', text: last.text + delta };
      } else {
        next.push({ type: 'text', text: delta });
      }
    }
  } else if (t === 'TEXT_MESSAGE_END') {
    /* streaming end marker — bubble already keyed by messageId */
  } else if (t === 'STATE_SNAPSHOT') {
    nextState =
      event.snapshot !== undefined ? event.snapshot : event.state ?? null;
  } else if (t === 'TOOL_CALL_START') {
    next.push({
      type: 'tool-call',
      toolCallId: String(event.toolCallId || ''),
      toolName: String(event.toolCallName || 'tool'),
      status: 'running',
    });
  } else if (t === 'TOOL_CALL_ARGS') {
    const id = String(event.toolCallId || '');
    const delta = String(event.delta ?? event.args ?? '');
    next = next.map((p) => {
      if (p.type === 'tool-call' && p.toolCallId === id) {
        return {
          ...p,
          argsText: (p.argsText || '') + delta,
          status: 'running' as const,
        };
      }
      return p;
    });
  } else if (t === 'TOOL_CALL_END' || t === 'TOOL_CALL_RESULT') {
    const id = String(event.toolCallId || '');
    next = next.map((p) => {
      if (p.type === 'tool-call' && p.toolCallId === id) {
        const err = event.error != null;
        return {
          ...p,
          status: err ? ('error' as const) : ('complete' as const),
          result: t === 'TOOL_CALL_RESULT' ? event.content : p.result,
        };
      }
      return p;
    });
  } else if (t === 'CUSTOM' && event.name === 'hitl.request') {
    const value = (event.value || {}) as Record<string, unknown>;
    const approval = readToolApproval(value);
    next.push({
      type: 'hitl',
      interruptId: String(value.interrupt_id || ''),
      status: 'pending',
      ...(approval ? { approval } : { payload: value.payload }),
    });
  } else if (t === 'CUSTOM' && event.name === 'hitl.resolved') {
    const value = (event.value || {}) as Record<string, unknown>;
    const id = String(value.interrupt_id || '');
    next = next.map((p) =>
      p.type === 'hitl' && p.interruptId === id
        ? {
            ...p,
            status: hitlStatus(value.decision),
            tool: `${value.server}.${value.tool}`,
            argsHash: String(value.args_sha256 ?? '').slice(0, 8),
          }
        : p,
    );
  } else if (t === 'CUSTOM' && event.name === 'a2ui') {
    const msgs = extractA2uiMessages(event.value);
    const updated = applyA2uiMessages(msgs, catalog, surfaces);
    surfaces = updated;
    const list = [...updated.values()];
    const idx = next.findIndex((p) => p.type === 'a2ui');
    const part: AgUiContentPart = { type: 'a2ui', surfaces: list };
    if (idx >= 0) next[idx] = part;
    else next.push(part);
  } else if (t === 'CUSTOM' && event.name === 'tools.unavailable') {
    next.push(toolsUnavailable((event.value as { servers?: unknown } | undefined)?.servers));
  } else if (t === 'CUSTOM' && event.name === 'answer.truncated') {
    next.push(answerTruncated((event.value as { tool_call?: unknown } | undefined)?.tool_call));
  } else if (t === 'CUSTOM' && event.name === 'answer.sources') {
    const part = readAnswerSources(event.value);
    if (part) next = [...next.filter((p) => p.type !== 'answer-sources'), part];
  } else if (t === 'RUN_FINISHED') {
    next = closeRun(next);
    done = true;
  } else if (t === 'RUN_ERROR') {
    next = closeRun(next, event.code, event.message);
    done = true;
  }

  return { content: next, surfaces, state: nextState, done };
}

function auraHeaders(h: AgUiHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  if (h.token) out.authorization = `Bearer ${h.token}`;
  if (h.tenantId) out['X-Aura-Tenant-Id'] = h.tenantId;
  if (h.principalId) out['X-Aura-Principal-Id'] = h.principalId;
  return out;
}

export function createAgUiClient(opts: AgUiClientOptions) {
  const base = opts.gatewayBase ?? '/agent';
  const fetchImpl = opts.fetchImpl ?? fetch;
  const catalog = opts.a2uiCatalog ?? DEFAULT_A2UI_CATALOG;

  async function postControl(runId: string, body: Record<string, unknown>): Promise<void> {
    const res = await fetchImpl(joinUrl(base, `/v1/runs/${runId}/control`), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auraHeaders(opts.headers),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw new Error(`control_failed:${res.status}`);
    }
  }

  async function* readSse(
    runId: string,
    afterSeq: number | undefined,
    signal?: AbortSignal,
    shown: AgUiContentPart[] = [],
  ): AsyncGenerator<AgUiUpdate> {
    const sseQs =
      afterSeq != null ? `?after_seq=${encodeURIComponent(String(afterSeq))}` : '';
    const sseRes = await fetchImpl(joinUrl(base, `/v1/runs/${runId}/events${sseQs}`), {
      headers: {
        accept: 'text/event-stream',
        ...auraHeaders(opts.headers),
      },
      signal,
    });
    if (!sseRes.ok || !sseRes.body) {
      throw new Error(`sse_failed:${sseRes.status}`);
    }

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = shown;
    let surfaces = new Map(
      shown.flatMap((p) => (p.type === 'a2ui' ? p.surfaces : [])).map((s) => [s.surfaceId, s]),
    );
    let state: unknown = null;
    let lastSeq = afterSeq ?? 0;

    try {
      while (true) {
        // A cut connection rejects; to the user that is the same as a stream that just ends.
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split(/\n\n/);
        buf = parts.pop() || '';
        for (const block of parts) {
          for (const ev of parseAgUiSseChunk(block + '\n\n')) {
            const seq = typeof ev.seq === 'number' ? ev.seq : Number(ev.seq);
            if (Number.isFinite(seq) && seq > lastSeq) lastSeq = seq;
            const out = applyAgUiEvent(content, ev, surfaces, catalog, state);
            content = out.content;
            surfaces = out.surfaces;
            state = out.state;
            yield { content, runId, lastSeq, state, ...(out.done ? { end: 'event' as const } : {}) };
            if (out.done) return;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    const stopped = signal?.aborted;
    content = closeRun(content, stopped ? 'cancelled' : 'stream_broken');
    yield { content, runId, lastSeq, state, end: stopped ? 'stopped' : 'broken' };
  }

  return {
    async *run(
      req: AgUiInvokeRequest,
      signal?: AbortSignal,
    ): AsyncGenerator<AgUiUpdate> {
      const invokeRes = await fetchImpl(joinUrl(base, '/v1/agent/invoke'), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...auraHeaders(opts.headers),
        },
        body: JSON.stringify({
          agent: req.agent,
          version: req.version,
          input: {
            text: req.text,
            ...(req.attachments && req.attachments.length
              ? { attachments: req.attachments }
              : {}),
          },
          session_id: req.sessionId,
          stream: req.stream !== false,
          ...(req.messages ? { messages: req.messages } : {}),
          ...(req.tools ? { tools: req.tools } : {}),
          ...(req.context ? { context: req.context } : {}),
          ...(req.state ? { state: req.state } : {}),
          // The agent tells the model the current time in this zone (the clock is the server's).
          forwardedProps: {
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            ...req.forwardedProps,
          },
        }),
        signal,
      });
      if (invokeRes.status !== 202) {
        throw new Error(`invoke_failed:${invokeRes.status}`);
      }
      const inv = (await invokeRes.json()) as { run_id?: string };
      const runId = inv.run_id;
      if (!runId) throw new Error('run_id_missing');

      yield* readSse(runId, undefined, signal);
    },

    /** Re-subscribe an existing run — GET /events only (no invoke). `shown`: the content up to `afterSeq`. */
    async *subscribeRun(
      runId: string,
      afterSeq?: number,
      signal?: AbortSignal,
      shown?: AgUiContentPart[],
    ): AsyncGenerator<AgUiUpdate> {
      yield* readSse(runId, afterSeq, signal, shown);
    },

    cancel(runId: string) {
      return postControl(runId, { type: 'cancel' });
    },
    hitlResume(runId: string, interruptId: string, payload?: unknown) {
      return postControl(runId, {
        type: 'hitl.resume',
        interrupt_id: interruptId,
        payload,
      });
    },
    toolResult(runId: string, toolCallId: string, result: unknown) {
      return postControl(runId, {
        type: 'tool_result',
        toolCallId,
        result,
      });
    },
    a2uiAction(runId: string, surfaceId: string, payload?: unknown) {
      return postControl(runId, {
        type: 'a2ui.action',
        surfaceId,
        payload,
      });
    },
  };
}
