import { describe, expect, it } from 'vitest';
import {
  applyFrame,
  createAuraGatewayAdapter,
  parseSseChunk,
} from './aura-gateway-adapter';

describe('aura-gateway-adapter', () => {
  it('parses SSE and merges token text', () => {
    const frames = parseSseChunk(
      [
        'data: {"type":"token","text":"hel"}',
        '',
        'data: {"type":"token","text":"lo"}',
        '',
        'data: {"type":"tool.started","tool":"weather","server":"weather"}',
        '',
        'data: {"type":"tool.finished","tool":"weather","ok":true}',
        '',
      ].join('\n'),
    );
    expect(frames).toHaveLength(4);
    const toolSeq = { n: 0 };
    let content = applyFrame([], frames[0], toolSeq);
    content = applyFrame(content, frames[1], toolSeq);
    expect(content).toEqual([{ type: 'text', text: 'hello' }]);
    content = applyFrame(content, frames[2], toolSeq);
    content = applyFrame(content, frames[3], toolSeq);
    expect(content[1]).toMatchObject({
      type: 'tool-call',
      toolName: 'weather',
      status: 'complete',
    });
  });

  it('runs invoke then SSE to completion', async () => {
    const chunks = [
      'data: {"type":"token","text":"hi"}\n\n',
      'data: {"type":"run.completed"}\n\n',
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

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/v1/agent/invoke')) {
        const body = JSON.parse(String(init?.body));
        expect(body.agent).toBe('research-agent');
        expect(body.version).toBe('1-nodejs');
        return new Response(JSON.stringify({ run_id: '01test-run' }), {
          status: 202,
        });
      }
      if (url.includes('/v1/runs/01test-run/events')) {
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response('no', { status: 404 });
    };

    const adapter = createAuraGatewayAdapter({
      gatewayBase: '/agent',
      headers: { tenantId: 't1', principalId: 'u1' },
      fetchImpl,
    });

    const texts: string[] = [];
    for await (const y of adapter.run({
      agent: 'research-agent',
      version: '1-nodejs',
      text: 'hello',
      sessionId: 's1',
    })) {
      texts.push(
        y.content
          .filter((c) => c.type === 'text')
          .map((c) => (c.type === 'text' ? c.text : ''))
          .join(''),
      );
    }
    expect(texts.at(-1)).toContain('hi');
  });

  it('rejects missing agent/version', async () => {
    const adapter = createAuraGatewayAdapter({
      headers: { tenantId: 't', principalId: 'p' },
      fetchImpl: async () => new Response('no', { status: 500 }),
    });
    await expect(
      adapter.run({ agent: '', version: '1', text: 'x', sessionId: 's' }).next(),
    ).rejects.toThrow(/agent_and_version_required/);
  });
});
