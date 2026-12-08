import { describe, expect, it } from 'vitest';
import {
  clearFeedback,
  listFeedback,
  toggleFeedback,
  upsertFeedback,
} from './feedback';

describe('feedback client', () => {
  it('lists ratings by message id', async () => {
    const map = await listFeedback({
      tenantId: 't1',
      principalId: 'u1',
      sessionId: 's1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            feedback: [
              { message_id: 'm1', rating: 'up' },
              { message_id: 'm2', rating: 'down' },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(map.get('m1')).toBe('up');
    expect(map.get('m2')).toBe('down');
  });

  it('upserts and clears', async () => {
    const methods: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      methods.push(String(init?.method ?? 'GET'));
      return new Response('{}', { status: 200 });
    };
    expect(
      await upsertFeedback({
        tenantId: 't1',
        principalId: 'u1',
        sessionId: 's1',
        messageId: 'm1',
        rating: 'up',
        fetchImpl,
      }),
    ).toBe(true);
    expect(
      await clearFeedback({
        tenantId: 't1',
        principalId: 'u1',
        messageId: 'm1',
        fetchImpl,
      }),
    ).toBe(true);
    expect(methods).toEqual(['PUT', 'DELETE']);
  });

  it('toggle clears when next is null', async () => {
    const methods: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      methods.push(String(init?.method ?? 'GET'));
      return new Response('{}', { status: 200 });
    };
    await toggleFeedback({
      tenantId: 't1',
      principalId: 'u1',
      sessionId: 's1',
      messageId: 'm1',
      next: null,
      previous: 'up',
      fetchImpl,
    });
    await toggleFeedback({
      tenantId: 't1',
      principalId: 'u1',
      sessionId: 's1',
      messageId: 'm1',
      next: 'down',
      previous: null,
      fetchImpl,
    });
    expect(methods).toEqual(['DELETE', 'PUT']);
  });
});
