import { describe, expect, it, vi } from 'vitest';
import {
  applyAgUiEvent,
  createAgUiClient,
  parseAgUiSseChunk,
} from './ag-ui-client';

describe('ag-ui-client', () => {
  it('parses AG-UI SSE and merges text by messageId', () => {
    const events = parseAgUiSseChunk(
      [
        'data: {"type":"TEXT_MESSAGE_START","messageId":"m1"}',
        '',
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1","delta":"hel"}',
        '',
        'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m1","delta":"lo"}',
        '',
        'data: {"type":"RUN_FINISHED"}',
        '',
      ].join('\n'),
    );
    expect(events).toHaveLength(4);
    let content: ReturnType<typeof applyAgUiEvent>['content'] = [];
    let surfaces = new Map();
    let state: unknown = null;
    for (const ev of events) {
      const out = applyAgUiEvent(content, ev, surfaces, ['Text'], state);
      content = out.content;
      surfaces = out.surfaces;
      state = out.state;
    }
    expect(content[0]).toEqual({
      type: 'text',
      text: 'hello',
      messageId: 'm1',
    });
  });

  it('keeps separate bubbles per messageId and replaces STATE_SNAPSHOT', () => {
    let content: ReturnType<typeof applyAgUiEvent>['content'] = [];
    let surfaces = new Map();
    let state: unknown = null;
    let out = applyAgUiEvent(
      content,
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'a', delta: 'one' },
      surfaces,
      ['Text'],
      state,
    );
    content = out.content;
    out = applyAgUiEvent(
      content,
      { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'x' },
      surfaces,
      ['Text'],
      out.state,
    );
    content = out.content;
    out = applyAgUiEvent(
      content,
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'b', delta: 'two' },
      surfaces,
      ['Text'],
      out.state,
    );
    content = out.content;
    out = applyAgUiEvent(
      content,
      { type: 'STATE_SNAPSHOT', snapshot: { plan: ['x'] } },
      surfaces,
      ['Text'],
      out.state,
    );
    const texts = content.filter((p) => p.type === 'text');
    expect(texts).toHaveLength(2);
    expect(texts[0]).toMatchObject({ messageId: 'a', text: 'one' });
    expect(texts[1]).toMatchObject({ messageId: 'b', text: 'two' });
    expect(out.state).toEqual({ plan: ['x'] });
  });

  it('applies a2ui CUSTOM and tool lifecycle', () => {
    let content: ReturnType<typeof applyAgUiEvent>['content'] = [];
    let surfaces = new Map();
    let out = applyAgUiEvent(
      content,
      {
        type: 'TOOL_CALL_START',
        toolCallId: 'c1',
        toolCallName: 'search',
      },
      surfaces,
      ['Text', 'Button'],
      null,
    );
    content = out.content;
    out = applyAgUiEvent(
      content,
      { type: 'TOOL_CALL_END', toolCallId: 'c1' },
      surfaces,
      ['Text', 'Button'],
      null,
    );
    content = out.content;
    expect(content[0]).toMatchObject({ type: 'tool-call', status: 'complete' });

    out = applyAgUiEvent(
      content,
      {
        type: 'CUSTOM',
        name: 'a2ui',
        value: {
          createSurface: {
            surfaceId: 'ui',
            components: [
              { id: '1', component: 'Text', text: 'x' },
              { id: '2', component: 'Nope' },
            ],
          },
        },
      },
      surfaces,
      ['Text', 'Button'],
      null,
    );
    expect(out.content.some((p) => p.type === 'a2ui')).toBe(true);
    const a2 = out.content.find((p) => p.type === 'a2ui');
    if (a2 && a2.type === 'a2ui') {
      expect(a2.surfaces[0].components).toHaveLength(1);
      expect(a2.surfaces[0].rejected).toContain('Nope');
    }
  });

  it('invokes then streams AG-UI and posts cancel', async () => {
    const chunks = [
      'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m","delta":"hi"}\n\n',
      'data: {"type":"RUN_FINISHED"}\n\n',
    ];
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(chunks[i]));
        i += 1;
      },
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/agent/invoke')) {
        return new Response(
          JSON.stringify({
            run_id: 'run-1',
            protocol: 'ag-ui',
            control_subject: 'aura.control.run-1',
          }),
          { status: 202 },
        );
      }
      if (url.includes('/events')) {
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.includes('/control')) {
        const body = JSON.parse(String(init?.body));
        expect(body.type).toBe('cancel');
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const client = createAgUiClient({
      gatewayBase: '/agent',
      headers: { tenantId: 't', principalId: 'p' },
      fetchImpl,
    });

    let last = '';
    for await (const step of client.run({
      agent: 'demo',
      version: '1',
      text: 'hi',
      sessionId: 's',
    })) {
      const text = step.content.find((c) => c.type === 'text');
      if (text && text.type === 'text') last = text.text;
    }
    expect(last).toBe('hi');
    await client.cancel('run-1');
    expect(fetchImpl).toHaveBeenCalled();
  });

  it('tells the Gateway the browser time zone, next to other forwardedProps', async () => {
    const bodies: { forwardedProps?: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.endsWith('/invoke')) return new Response('data: {"type":"RUN_FINISHED","seq":1}\n\n', { status: 200 });
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('{"run_id":"r"}', { status: 202 });
    }) as unknown as typeof fetch;
    const c = createAgUiClient({ headers: { tenantId: 't', principalId: 'p' }, fetchImpl });
    const req = { agent: 'a', version: '1', text: 'x', sessionId: 's' };
    for await (const _ of c.run(req)) void _;
    for await (const _ of c.run({ ...req, forwardedProps: { reasoning: 'high' } })) void _;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(timezone).toBeTruthy();
    expect(bodies.map((b) => b.forwardedProps)).toEqual([{ timezone }, { timezone, reasoning: 'high' }]);
  });

  it('sends the login token on every Gateway call, and none without a session', async () => {
    const seen: [string, Record<string, string>][] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push([url, init?.headers as Record<string, string>]);
      return url.endsWith('/invoke')
        ? new Response('{"run_id":"r"}', { status: 202 })
        : new Response('data: {"type":"RUN_FINISHED","seq":1}\n\n', { status: 200 });
    }) as unknown as typeof fetch;
    const calls = async (token?: string) => {
      seen.length = 0;
      const c = createAgUiClient({ headers: { tenantId: 't', principalId: 'p', token }, fetchImpl });
      for await (const _ of c.run({ agent: 'a', version: '1', text: 'x', sessionId: 's' })) void _;
      await c.hitlResume('r', 'i', { decision: 'approve' });
      return seen.map(([u, h]) => [u.split('/').pop(), h.authorization]);
    };
    expect(await calls('tok')).toEqual([
      ['invoke', 'Bearer tok'],
      ['events', 'Bearer tok'],
      ['control', 'Bearer tok'],
    ]);
    expect((await calls()).every(([, a]) => a === undefined)).toBe(true);
  });

  it('subscribeRun streams events without invoke', async () => {
    const chunks = [
      'data: {"type":"TEXT_MESSAGE_CONTENT","messageId":"m","delta":"re","seq":3}\n\n',
      'data: {"type":"RUN_FINISHED","seq":4}\n\n',
    ];
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(chunks[i]));
        i += 1;
      },
    });

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/agent/invoke')) {
        throw new Error('invoke_must_not_be_called');
      }
      if (url.includes('/v1/runs/run-x/events?after_seq=2')) {
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('nope', { status: 404 });
    }) as unknown as typeof fetch;

    const client = createAgUiClient({
      gatewayBase: '/agent',
      headers: { tenantId: 't', principalId: 'p' },
      fetchImpl,
    });

    let last = '';
    let lastSeq = 0;
    for await (const step of client.subscribeRun('run-x', 2)) {
      lastSeq = step.lastSeq;
      const text = step.content.find((c) => c.type === 'text');
      if (text && text.type === 'text') last = text.text;
    }
    expect(last).toBe('re');
    expect(lastSeq).toBe(4);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
