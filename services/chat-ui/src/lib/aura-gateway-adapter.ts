/**
 * Aura Gateway adapter — assistant-ui ChatModelAdapter-compatible shape.
 * POST /v1/agent/invoke → SSE /v1/runs/:run_id/events → content parts.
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

export function applyFrame(
  content: ContentPart[],
  frame: StreamFrame,
  toolSeq: { n: number },
): ContentPart[] {
  const next = content.slice();
  const t = frame.type;
  if (t === 'token' && typeof frame.text === 'string') {
    const last = next[next.length - 1];
    if (last && last.type === 'text') {
      next[next.length - 1] = { type: 'text', text: last.text + frame.text };
    } else {
      next.push({ type: 'text', text: frame.text });
    }
    return next;
  }
  if (t === 'tool.started' && typeof frame.tool === 'string') {
    toolSeq.n += 1;
    next.push({
      type: 'tool-call',
      toolCallId: `tool-${toolSeq.n}`,
      toolName: frame.tool,
      args: frame.server ? { server: frame.server } : undefined,
      status: 'running',
    });
    return next;
  }
  if (t === 'tool.finished' && typeof frame.tool === 'string') {
    for (let i = next.length - 1; i >= 0; i -= 1) {
      const p = next[i];
      if (p.type === 'tool-call' && p.toolName === frame.tool && p.status === 'running') {
        next[i] = {
          ...p,
          status: frame.ok === false ? 'error' : 'complete',
          result: { ok: frame.ok !== false, server: frame.server },
        };
        break;
      }
    }
    return next;
  }
  if (t === 'error') {
    const msg = frame.message || frame.error || 'run_error';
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
          if (frame.type === 'run.completed' || frame.type === 'error') {
            return;
          }
        }
      }
    }
  }

  return { run };
}

export type AuraGatewayAdapter = ReturnType<typeof createAuraGatewayAdapter>;
