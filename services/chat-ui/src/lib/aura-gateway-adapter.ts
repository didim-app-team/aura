/**
 * Aura Gateway adapter — assistant-ui ChatModelAdapter-compatible shape.
 * POST /v1/agent/invoke → SSE (AG-UI events; legacy Aura frames still accepted).
 */

export type AuraGatewayHeaders = {
  tenantId: string;
  principalId: string;
};

export type AuraInvokeRequest = {
  agent: string;
  version: string;
  text: string;
  sessionId: string;
  stream?: boolean;
};

export type ContentPart =
  | { type: 'text'; text: string }
  | {
      type: 'tool-call';
      toolCallId: string;
      toolName: string;
      args?: Record<string, unknown>;
      result?: unknown;
      status: 'running' | 'complete' | 'error';
    };

export type AdapterYield = {
  content: ContentPart[];
};

export type AuraGatewayAdapterOptions = {
  /** Browser path prefix to gateway, default `/agent` (nginx → aura-gateway). */
  gatewayBase?: string;
  headers: AuraGatewayHeaders;
  fetchImpl?: typeof fetch;
};

type StreamFrame = {
  type?: string;
  text?: string;
  tool?: string;
  server?: string;
  ok?: boolean;
  message?: string;
  error?: string;
};

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

export function parseSseChunk(chunk: string): StreamFrame[] {
  const frames: StreamFrame[] = [];
  for (const block of chunk.split(/\n\n+/)) {
    const dataLines = block
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart());
    if (!dataLines.length) continue;
    const raw = dataLines.join('\n');
    if (!raw || raw === '[DONE]') continue;
    try {
      const parsed = JSON.parse(raw) as StreamFrame;
      if (parsed && typeof parsed === 'object') frames.push(parsed);
    } catch {
      /* ignore non-JSON data lines (e.g. subject) */
    }
  }
  return frames;
}

type AnyFrame = StreamFrame & {
  delta?: string;
  toolCallId?: string;
  toolCallName?: string;
  message?: string;
};

export function applyFrame(
  content: ContentPart[],
  frame: StreamFrame,
  toolSeq: { n: number },
): ContentPart[] {
  const next = content.slice();
  const f = frame as AnyFrame;
  const t = f.type;
  // AG-UI (Gateway edge translation)
  if (t === 'TEXT_MESSAGE_CONTENT' && typeof f.delta === 'string') {
    const last = next[next.length - 1];
    if (last && last.type === 'text') {
      next[next.length - 1] = { type: 'text', text: last.text + f.delta };
    } else {
      next.push({ type: 'text', text: f.delta });
    }
    return next;
  }
  if (t === 'TOOL_CALL_START' && typeof f.toolCallName === 'string') {
    next.push({
      type: 'tool-call',
      toolCallId: String(f.toolCallId || `tool-${++toolSeq.n}`),
      toolName: f.toolCallName,
      status: 'running',
    });
    return next;
  }
  if (t === 'TOOL_CALL_END' || t === 'TOOL_CALL_RESULT') {
    const id = String(f.toolCallId || '');
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const p = next[i];
      if (p.type === 'tool-call' && (p.toolCallId === id || (!id && p.status === 'running'))) {
        next[i] = { ...p, status: 'complete' };
        break;
      }
    }
    return next;
  }
  if (t === 'RUN_ERROR') {
    next.push({ type: 'text', text: `\n[error] ${f.message || 'run_error'}` });
    return next;
  }
  if (t === 'RUN_FINISHED' || t === 'RUN_STARTED') {
    return next;
  }
  // Legacy Aura frames
  if (t === 'token' && typeof f.text === 'string') {
    const last = next[next.length - 1];
    if (last && last.type === 'text') {
      next[next.length - 1] = { type: 'text', text: last.text + f.text };
    } else {
      next.push({ type: 'text', text: f.text });
    }
    return next;
  }
  if (t === 'tool.started' && typeof f.tool === 'string') {
    toolSeq.n += 1;
    next.push({
      type: 'tool-call',
      toolCallId: `tool-${toolSeq.n}`,
      toolName: f.tool,
      args: f.server ? { server: f.server } : undefined,
      status: 'running',
    });
    return next;
  }
  if (t === 'tool.finished' && typeof f.tool === 'string') {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const p = next[i];
      if (p.type === 'tool-call' && p.toolName === f.tool && p.status === 'running') {
        next[i] = {
          ...p,
          status: f.ok === false ? 'error' : 'complete',
          result: { ok: f.ok !== false, server: f.server },
        };
        break;
      }
    }
    return next;
  }
  if (t === 'error') {
    const msg = f.message || f.error || 'run_error';
    next.push({ type: 'text', text: `\n[error] ${msg}` });
  }
  return next;
}

export function createAuraGatewayAdapter(opts: AuraGatewayAdapterOptions) {
  const gatewayBase = opts.gatewayBase ?? '/agent';
  const fetchImpl = opts.fetchImpl ?? fetch;

  async function* run(
    req: AuraInvokeRequest,
    signal?: AbortSignal,
  ): AsyncGenerator<AdapterYield, void, unknown> {
    if (!req.agent || !req.version) {
      throw new Error('agent_and_version_required');
    }
    if (!opts.headers.tenantId || !opts.headers.principalId) {
      throw new Error('principal_headers_required');
    }

    const invokeRes = await fetchImpl(joinUrl(gatewayBase, '/v1/agent/invoke'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-aura-tenant-id': opts.headers.tenantId,
        'x-aura-principal-id': opts.headers.principalId,
      },
      body: JSON.stringify({
        agent: req.agent,
        version: req.version,
        input: { text: req.text },
        session_id: req.sessionId,
        stream: req.stream !== false,
      }),
      signal,
    });

    if (invokeRes.status === 429) {
      throw new Error('rate_limited');
    }
    if (invokeRes.status !== 202) {
      const body = await invokeRes.text();
      throw new Error(`invoke_failed:${invokeRes.status}:${body.slice(0, 200)}`);
    }
    const invoked = (await invokeRes.json()) as { run_id?: string };
    const runId = invoked.run_id;
    if (!runId || typeof runId !== 'string') {
      throw new Error('run_id_missing');
    }

    const eventsRes = await fetchImpl(
      joinUrl(gatewayBase, `/v1/runs/${encodeURIComponent(runId)}/events`),
      {
        method: 'GET',
        headers: {
          accept: 'text/event-stream',
          'x-aura-tenant-id': opts.headers.tenantId,
          'x-aura-principal-id': opts.headers.principalId,
        },
        signal,
      },
    );
    if (!eventsRes.ok || !eventsRes.body) {
      throw new Error(`sse_open_failed:${eventsRes.status}`);
    }

    const postCancel = async () => {
      try {
        await fetchImpl(joinUrl(gatewayBase, `/v1/runs/${encodeURIComponent(runId)}/control`), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-aura-tenant-id': opts.headers.tenantId,
            'x-aura-principal-id': opts.headers.principalId,
          },
          body: JSON.stringify({ type: 'cancel' }),
        });
      } catch {
        /* best-effort */
      }
    };

    if (signal) {
      if (signal.aborted) {
        await postCancel();
        return;
      }
      signal.addEventListener('abort', () => {
        void postCancel();
      });
    }

    const reader = eventsRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content: ContentPart[] = [];
    const toolSeq = { n: 0 };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\n\n/);
      buffer = parts.pop() ?? '';
      for (const chunk of parts) {
        const frames = parseSseChunk(chunk + '\n\n');
        for (const frame of frames) {
          content = applyFrame(content, frame, toolSeq);
          yield { content: content.map((c) => ({ ...c })) };
          if (
            frame.type === 'run.completed' ||
            frame.type === 'error' ||
            frame.type === 'RUN_FINISHED' ||
            frame.type === 'RUN_ERROR'
          ) {
            return;
          }
        }
      }
    }
  }

  return { run };
}

export type AuraGatewayAdapter = ReturnType<typeof createAuraGatewayAdapter>;
