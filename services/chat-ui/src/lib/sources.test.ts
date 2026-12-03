import { describe, expect, it } from 'vitest';
import { listActiveAgents } from './sources';

describe('listActiveAgents', () => {
  it('filters active agents only', async () => {
    const agents = await listActiveAgents({
      tenantId: 't1',
      adminBearer: 'ops-dev-token',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            sources: [
              {
                id: 'a1',
                kind: 'agent',
                name: 'research-agent',
                version: '1-nodejs',
                status: 'active',
              },
              {
                id: 'm1',
                kind: 'mcp',
                name: 'weather',
                version: '1',
                status: 'active',
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(agents).toHaveLength(1);
    expect(agents[0].name).toBe('research-agent');
  });

  it('returns empty when catalog missing or error (no fake agent)', async () => {
    await expect(
      listActiveAgents({
        tenantId: 't1',
        fetchImpl: async () => new Response('no', { status: 500 }),
      }),
    ).resolves.toEqual([]);
    await expect(
      listActiveAgents({
        tenantId: 't1',
        fetchImpl: async () =>
          new Response(JSON.stringify({ sources: [] }), { status: 200 }),
      }),
    ).resolves.toEqual([]);
  });
});
