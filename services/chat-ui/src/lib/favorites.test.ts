import { describe, expect, it } from 'vitest';
import {
  listFavorites,
  starFavorite,
  toggleFavorite,
  unstarFavorite,
} from './favorites';

describe('favorites client', () => {
  it('lists source_meta ids', async () => {
    const set = await listFavorites({
      tenantId: 't1',
      principalId: 'u1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            favorites: [
              { source_meta_id: 'a1' },
              { source_meta_id: 'a2' },
            ],
          }),
          { status: 200 },
        ),
    });
    expect([...set].sort()).toEqual(['a1', 'a2']);
  });

  it('throws ApiError on HTTP failure (not empty set)', async () => {
    await expect(
      listFavorites({
        tenantId: 't1',
        principalId: 'u1',
        fetchImpl: async () => new Response('nope', { status: 500 }),
      }),
    ).rejects.toMatchObject({ kind: 'server', status: 500 });
  });

  it('stars and unstars', async () => {
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return new Response(JSON.stringify({ favorite: true }), { status: 200 });
    };
    expect(
      await starFavorite({
        tenantId: 't1',
        principalId: 'u1',
        sourceMetaId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        fetchImpl,
      }),
    ).toBe(true);
    expect(
      await unstarFavorite({
        tenantId: 't1',
        principalId: 'u1',
        sourceMetaId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        fetchImpl,
      }),
    ).toBe(true);
    expect(calls[0]).toContain('PUT');
    expect(calls[1]).toContain('DELETE');
  });

  it('toggle picks put vs delete', async () => {
    const methods: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      methods.push(String(init?.method ?? 'GET'));
      return new Response('{}', { status: 200 });
    };
    await toggleFavorite({
      tenantId: 't1',
      principalId: 'u1',
      sourceMetaId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      currentlyFavorite: false,
      fetchImpl,
    });
    await toggleFavorite({
      tenantId: 't1',
      principalId: 'u1',
      sourceMetaId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      currentlyFavorite: true,
      fetchImpl,
    });
    expect(methods).toEqual(['PUT', 'DELETE']);
  });
});
