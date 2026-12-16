import { describe, expect, it } from 'vitest';
import {
  type ChatHistoryItem,
  hydrateChatHistory,
  mergeChatHistory,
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
              { role: 'assistant', content: '맑아요', created_at: '2026-12-15T23:48:05Z' },
              { role: 'tool', content: '{}' },
              { role: 'assistant' },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(h?.messages).toEqual([
      { role: 'user', text: '서울 날씨', createdAt: Date.parse('2026-12-15T23:48:00Z') },
      { role: 'assistant', text: '맑아요', createdAt: Date.parse('2026-12-15T23:48:05Z') },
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
