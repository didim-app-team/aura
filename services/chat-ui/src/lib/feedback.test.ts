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

  it('stores and clears a vote under the run of the answer it was given on', async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        method: String(init?.method ?? 'GET'),
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response('{}', { status: 200 });
    };
    const opts = { tenantId: 't1', principalId: 'u1', sessionId: 's1', fetchImpl };
    await toggleFeedback({ ...opts, runId: 'run-a', next: 'down' });
    await toggleFeedback({ ...opts, runId: 'run-a', next: null });
    expect(calls).toEqual([
      {
        method: 'PUT',
        url: '/v1/feedback',
        body: { session_id: 's1', message_id: 'turn:run-a', rating: 'down', run_id: 'run-a' },
      },
      { method: 'DELETE', url: '/v1/feedback/turn%3Arun-a', body: null },
    ]);
  });
});
