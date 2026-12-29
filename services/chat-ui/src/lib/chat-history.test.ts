import { describe, expect, it } from 'vitest';
import {
  type ChatHistoryItem,
  hydrateChatHistory,
  mergeChatHistory,
  resummarizeChatHistory,
  restoredContent,
  touchChatHistory,
} from './chat-history';

const row = (
  sessionId: string,
  updatedAt: string,
  extra: Partial<ChatHistoryItem> = {},
): ChatHistoryItem => ({
  sessionId,
  title: sessionId,
  summary: '',
  agentName: 'a',
  agentVersion: '1',
  updatedAt,
  ...extra,
});

describe('touchChatHistory', () => {
  it('prepends a new session as pending', () => {
    const out = touchChatHistory([row('s1', '2026-12-15T00:00:00Z')], {
      sessionId: 's2',
      title: '서울 날씨',
      agentName: 'test1',
      agentVersion: '0.0.1',
      nowIso: '2026-12-15T01:00:00Z',
    });
    expect(out.map((r) => r.sessionId)).toEqual(['s2', 's1']);
    expect(out[0]).toMatchObject({
      title: '서울 날씨',
      agentName: 'test1',
      updatedAt: '2026-12-15T01:00:00Z',
      pending: true,
    });
  });

  it('moves an existing session to the top and keeps its title', () => {
    const out = touchChatHistory(
      [row('s1', '2026-12-15T00:00:00Z'), row('s2', '2026-12-14T00:00:00Z', { title: '원래 제목' })],
      {
        sessionId: 's2',
        title: '두 번째 질문',
        agentName: 'a',
        agentVersion: '1',
        nowIso: '2026-12-15T01:00:00Z',
      },
    );
    expect(out.map((r) => r.sessionId)).toEqual(['s2', 's1']);
    expect(out[0].title).toBe('원래 제목');
    expect(out[0].updatedAt).toBe('2026-12-15T01:00:00Z');
    expect(out[0].pending).toBeUndefined();
  });

  it('truncates a long first message for the title', () => {
    const out = touchChatHistory([], {
      sessionId: 's1',
      title: 'x'.repeat(200),
      agentName: 'a',
      agentVersion: '1',
      nowIso: '2026-12-15T01:00:00Z',
    });
    expect(out[0].title.length).toBeLessThanOrEqual(80);
  });
});

describe('mergeChatHistory', () => {
  const now = Date.parse('2026-12-15T01:00:00Z');

  it('server rows replace pending rows with the same session', () => {
    const local = [row('s2', '2026-12-15T00:59:00Z', { pending: true, title: 'tmp' })];
    const server = [row('s2', '2026-12-15T00:59:30Z', { title: '서버 제목' })];
    const out = mergeChatHistory(server, local, now);
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe('서버 제목');
    expect(out[0].pending).toBeUndefined();
  });

  it('keeps recent pending rows the server has not stored yet, newest first', () => {
    const local = [row('s9', '2026-12-15T00:59:50Z', { pending: true })];
    const server = [row('s1', '2026-12-15T00:00:00Z')];
    expect(mergeChatHistory(server, local, now).map((r) => r.sessionId)).toEqual([
      's9',
      's1',
    ]);
  });

  it('drops stale pending rows and non-pending local rows', () => {
    const local = [
      row('old', '2026-12-15T00:40:00Z', { pending: true }),
      row('gone', '2026-12-15T00:59:00Z'),
    ];
    expect(mergeChatHistory([], local, now)).toEqual([]);
  });
});

describe('hydrateChatHistory', () => {
  it('parses verbatim messages, dropping malformed rows', async () => {
    const h = await hydrateChatHistory({
      tenantId: 't',
      principalId: 'u',
      sessionId: 's1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            session_id: 's1',
            summary: '요약',
            recent_turns: ['x'],
            messages: [
              { role: 'user', content: '서울 날씨', created_at: '2026-12-15T23:48:00Z' },
              { role: 'assistant', content: '맑아요', parts: [{ type: 'text', text: '맑아요' }], turn_id: 'turn:run-1', created_at: '2026-12-15T23:48:05Z' },
              { role: 'tool', content: '{}' },
              { role: 'assistant' },
              { role: 'assistant', content: '', parts: [] },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(h?.messages).toEqual([
      { role: 'user', text: '서울 날씨', parts: [], createdAt: Date.parse('2026-12-15T23:48:00Z') },
      { role: 'assistant', text: '맑아요', parts: [{ type: 'text', text: '맑아요' }], createdAt: Date.parse('2026-12-15T23:48:05Z'), runId: 'run-1' },
    ]);
  });

  it('older servers without messages give an empty list', async () => {
    const h = await hydrateChatHistory({
      tenantId: 't',
      principalId: 'u',
      sessionId: 's1',
      fetchImpl: async () =>
        new Response(JSON.stringify({ summary: 's', recent_turns: [] }), {
          status: 200,
        }),
    });
    expect(h?.messages).toEqual([]);
  });
});

describe('restoredContent', () => {
  const a2ui = [
    {
      createSurface: {
        surfaceId: 's1',
        components: [
          { id: 'c1', component: 'Text', text: '서울 3도' },
          { id: 'x', component: 'Chart' },
        ],
      },
    },
  ];

  it('rebuilds text, tool and A2UI parts in stored order like the live stream', () => {
    const out = restoredContent('fallback', [
      { type: 'text', text: '서울 날씨입니다.' },
      {
        type: 'tool-call',
        toolCallId: 'c1',
        toolName: 'weather',
        argsText: '{"city":"서울"}',
        result: { temp: 3 },
        status: 'complete',
      },
      { type: 'a2ui', messages: a2ui },
      { type: 'text', text: '표를 확인하세요.' },
    ]);
    expect(out.map((p) => p.type)).toEqual(['text', 'tool-call', 'a2ui', 'text']);
    expect(out[1]).toMatchObject({ toolName: 'weather', result: { temp: 3 }, status: 'complete' });
    const a = out[2];
    if (a.type !== 'a2ui') throw new Error('a2ui');
    expect(a.surfaces).toHaveLength(1);
    expect(a.surfaces[0].components.map((c) => c.id)).toEqual(['c1']);
    // catalog-outside components are rejected exactly like live rendering
    expect(a.surfaces[0].rejected).toEqual(['Chart']);
  });

  it('falls back to the text content when there are no parts', () => {
    expect(restoredContent('맑아요', [])).toEqual([{ type: 'text', text: '맑아요' }]);
  });

  it('skips omitted or malformed parts', () => {
    const out = restoredContent('답', [
      { type: 'a2ui', messages: [], omitted: true },
      { type: 'tool-call', toolName: 'w', omitted: true },
      { type: 'nope' },
      'junk',
    ]);
    // everything skipped → the plain text
    expect(out).toEqual([{ type: 'text', text: '답' }]);
  });
});

describe('resummarizeChatHistory', () => {
  it('POSTs to the owner route and returns the new title/summary', async () => {
    let url = '';
    let method = '';
    const out = await resummarizeChatHistory({
      tenantId: 't',
      principalId: 'u',
      sessionId: 's 1',
      fetchImpl: async (input, init) => {
        url = String(input);
        method = String(init?.method);
        return new Response(JSON.stringify({ session_id: 's 1', title: '서울 날씨', summary: '맑음 안내' }), { status: 200 });
      },
    });
    expect(url).toBe('/v1/chat/sessions/s%201/resummarize');
    expect(method).toBe('POST');
    expect(out).toEqual({ ok: true, title: '서울 날씨', summary: '맑음 안내' });
  });

  it('reports the server error code', async () => {
    const out = await resummarizeChatHistory({
      tenantId: 't',
      principalId: 'u',
      sessionId: 's',
      fetchImpl: async () => new Response(JSON.stringify({ error: 'summarizer_unavailable' }), { status: 503 }),
    });
    expect(out).toEqual({ ok: false, error: 'summarizer_unavailable' });
  });
});
