/** How a run that did not finish looks: the real client over a stream, then the real thread view. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageThread } from '@/components/MessageThread';
import { createAgUiClient, type AgUiContentPart } from './ag-ui-client';
import { restoredContent } from './chat-history';
import { buildInvokeMessages } from './conversation-history';

type Stream = { write(s: string): void; end(s?: string): void; destroy(): void };

/** A Gateway whose event stream the test writes; like fetch, it breaks when the caller aborts. */
function serve(events: (res: Stream) => void) {
  const fetchImpl = (async (_url, init) => {
    if (init?.method === 'POST') return new Response('{"run_id":"r1"}', { status: 202 });
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        const write = (s: string) => c.enqueue(new TextEncoder().encode(s));
        init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
        events({
          write,
          end: (s) => {
            if (s) write(s);
            c.close();
          },
          destroy: () => c.error(new TypeError('network error')),
        });
      },
    });
    return new Response(body, { status: 200 });
  }) as typeof fetch;
  return createAgUiClient({ headers: { tenantId: 't', principalId: 'p' }, fetchImpl });
}

const line = (e: object) => `data: ${JSON.stringify(e)}\n\n`;
const TEXT = { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: '서울은', seq: 1 };
const TOOL = { type: 'TOOL_CALL_START', toolCallId: 'c1', toolCallName: 'send_mail', seq: 2 };

async function run(events: (res: Stream) => void, signal?: AbortSignal) {
  const client = serve(events);
  let last: { content: AgUiContentPart[]; end?: string } = { content: [] };
  for await (const y of client.run({ agent: 'a', version: '1', text: 'hi', sessionId: 's' }, signal)) last = y;
  return last;
}

const shown = (content: AgUiContentPart[], busy = false) =>
  renderToStaticMarkup(
    createElement(MessageThread, { messages: [{ id: 'x', role: 'assistant', content }], busy }),
  );

describe('a run that did not finish', () => {
  it.each([
    [{ code: 'llm_unavailable', message: 'llm_unavailable' }, 'AI 모델에 연결할 수 없습니다'],
    [{ code: 'llm_rate_limited', message: 'llm_rate_limited' }, '요청이 많아'],
    [{ code: 'llm_budget_exceeded' }, '사용 한도'],
    [{ code: 'task_outcome_unknown', message: 'x' }, '이미 처리됐을 수 있으니'],
    [{ code: 'run_lost', message: 'x' }, '이미 처리됐을 수 있으니'],
    // task-bridge wraps the function's code; older agents send only a message.
    [{ code: 'function_error', message: 'agent_step_limit' }, '너무 많은 단계'],
    [{ message: 'cancelled' }, '중단했습니다'],
    [{ code: 'function_error', message: 'pg: no route to 10.0.0.1' }, '답변을 만들지 못했습니다'],
    [{}, '답변을 만들지 못했습니다'],
  ])('RUN_ERROR %j is told in a sentence', async (error, sentence) => {
    const { content } = await run((res) => res.end(line(TEXT) + line(TOOL) + line({ type: 'RUN_ERROR', ...error })));
    const html = shown(content);
    expect(html).toContain('서울은');
    expect(html).toContain(sentence);
    expect(html).not.toMatch(/10\.0\.0\.1|function_error|llm_|실행 중/);
  });

  it('tells of a stream that ends or breaks without an end event', async () => {
    for (const cut of [(r: Stream) => r.end(), (r: Stream) => r.destroy()]) {
      const { content, end } = await run((res) => {
        res.write(line(TEXT) + line(TOOL));
        setTimeout(() => cut(res), 30);
      });
      expect(end).toBe('broken');
      expect(shown(content)).toContain('연결이 끊겨');
      expect(shown(content)).not.toContain('실행 중');
    }
  });

  it('tells that the user stopped it', async () => {
    const ac = new AbortController();
    const { content } = await run((res) => {
      res.write(line(TEXT) + line(TOOL));
      setTimeout(() => ac.abort(), 30);
    }, ac.signal);
    expect(shown(content)).toContain('중단했습니다');
    expect(shown(content)).not.toContain('실행 중');
  });

  it('a finished run leaves no tool running and says nothing more', async () => {
    const { content, end } = await run((res) => res.end(line(TEXT) + line(TOOL) + line({ type: 'RUN_FINISHED' })));
    expect(end).toBe('event');
    expect(content.map((p) => p.type)).toEqual(['text', 'tool-call']);
    expect(shown(content)).not.toContain('실행 중');
  });

  it('is not sent to the agent as its own words', async () => {
    const { content } = await run((res) => res.end(line(TEXT) + line({ type: 'RUN_ERROR' })));
    expect(buildInvokeMessages([{ role: 'assistant', content }], 'again')).toEqual([
      { role: 'assistant', content: '서울은' },
      { role: 'user', content: 'again' },
    ]);
  });

  it('a stream picked up again keeps what was already shown', async () => {
    const client = serve((res) => res.end(line({ ...TEXT, delta: ' 맑음', seq: 3 }) + line({ type: 'RUN_FINISHED' })));
    let content: AgUiContentPart[] = [{ type: 'text', text: '서울은', messageId: 'm' }];
    for await (const y of client.subscribeRun('r1', 2, undefined, content)) content = y.content;
    expect(content).toEqual([{ type: 'text', text: '서울은 맑음', messageId: 'm' }]);
  });
});

describe('an answer cut at the output limit', () => {
  it.each([
    [false, '답변이 길어 중간에 끝났습니다.'],
    [true, '도구를 실행하지 않았습니다'],
  ])('keeps its text and says so, live and in a reopened chat (tool call: %s)', async (tool, notice) => {
    const event = { type: 'CUSTOM', name: 'answer.truncated', value: { tool_call: tool } };
    const { content } = await run((res) => res.end(line(TEXT) + line(event) + line({ type: 'RUN_FINISHED' })));
    const restored = restoredContent('서울은', [
      { type: 'text', text: '서울은' },
      { type: 'answer-truncated', toolCall: tool },
    ]);
    for (const c of [content, restored]) {
      expect(shown(c)).toContain('서울은');
      expect(shown(c)).toContain(notice);
      expect(c.filter((p) => p.type === 'notice').map((p) => p.type === 'notice' && p.tone)).toEqual(['info']);
      expect(buildInvokeMessages([{ role: 'assistant', content: c }], 'again')[0]).toEqual({
        role: 'assistant',
        content: '서울은',
      });
    }
  });
});

describe('tools that could not be loaded', () => {
  const EVENT = { type: 'CUSTOM', name: 'tools.unavailable', value: { servers: ['gcalendar', 'gdrive'] } };

  it('are named, live and in a reopened chat', async () => {
    const { content } = await run((res) => res.end(line(EVENT) + line(TEXT) + line({ type: 'RUN_FINISHED' })));
    const restored = restoredContent('서울은', [
      { type: 'tools-unavailable', servers: ['gcalendar', 'gdrive'] },
      { type: 'text', text: '서울은' },
    ]);
    for (const c of [content, restored]) {
      expect(shown(c)).toContain('gcalendar, gdrive');
      expect(shown(c)).toContain('서울은');
    }
  });

  it('do not hide that the answer is still coming', async () => {
    const { content } = await run((res) => res.end(line(EVENT) + line({ type: 'RUN_FINISHED' })));
    expect(shown(content, true)).toContain('응답 대기 중');
  });
});
