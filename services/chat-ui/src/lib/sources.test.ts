import { describe, expect, it } from 'vitest';
import { listActiveAgents, listActiveMcpSources } from './sources';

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

  it('hides ephemeral agents by default', async () => {
    const agents = await listActiveAgents({
      tenantId: 't1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            sources: [
              {
                id: 'a1',
                kind: 'agent',
                name: 'pub',
                version: '1',
                status: 'active',
                ephemeral: false,
              },
              {
                id: 'a2',
                kind: 'agent',
                name: 'tmp',
                version: '1',
                status: 'active',
                ephemeral: true,
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(agents.map((a) => a.name)).toEqual(['pub']);
  });

  it('preserves config visibility/owner/goal and includeEphemeral', async () => {
    const agents = await listActiveAgents({
      tenantId: 't1',
      includeEphemeral: true,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            sources: [
              {
                id: 'a2',
                kind: 'agent',
                name: 'draft',
                version: '0.0.1',
                status: 'active',
                ephemeral: true,
                config: {
                  goal: 'help',
                  visibility: 'group',
                  owner_principal_id: 'u1',
                },
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({
      goal: 'help',
      visibility: 'group',
      ownerPrincipalId: 'u1',
      ephemeral: true,
    });
    expect(agents[0].config?.goal).toBe('help');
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

describe('listActiveMcpSources', () => {
  it('lists active mcp kind only', async () => {
    const mcps = await listActiveMcpSources({
      tenantId: 't1',
      fetchImpl: async (input) => {
        expect(String(input)).toContain('kind=mcp');
        return new Response(
          JSON.stringify({
            sources: [
              {
                id: 'm1',
                kind: 'mcp',
                name: 'weather',
                version: '1',
                status: 'active',
              },
              {
                id: 'a1',
                kind: 'agent',
                name: 'x',
                version: '1',
                status: 'active',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(mcps.map((m) => m.name)).toEqual(['weather']);
  });
});
