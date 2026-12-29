import { agentDisplayName, agentLabelByName } from './agent-name';
import { describe, expect, it } from 'vitest';
import {
  createCreateAgentSource,
  isPersonalMcpTool,
  listActiveAgents,
  listActiveMcpSources,
  mcpToolDescription,
} from './sources';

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

  it('labels summarized list rows (no config) with display_name — gallery + History', async () => {
    const agents = await listActiveAgents({
      tenantId: 't1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            sources: [
              {
                id: 'a3',
                kind: 'agent',
                name: 'notion-helper-1a2b3c4d',
                version: '1',
                status: 'active',
                display_name: '노션 에이전트',
              },
            ],
          }),
          { status: 200 },
        ),
    });
    expect(agentDisplayName(agents[0])).toBe('노션 에이전트');
    expect(agentLabelByName(agents)('notion-helper-1a2b3c4d')).toBe('노션 에이전트');
  });

  it('returns empty only on 200 with empty sources (not on HTTP error)', async () => {
    await expect(
      listActiveAgents({
        tenantId: 't1',
        fetchImpl: async () =>
          new Response(JSON.stringify({ sources: [] }), { status: 200 }),
      }),
    ).resolves.toEqual([]);
  });

  it('throws ApiError on 401/403/5xx instead of []', async () => {
    await expect(
      listActiveAgents({
        tenantId: 't1',
        fetchImpl: async () => new Response('no', { status: 401 }),
      }),
    ).rejects.toMatchObject({ kind: 'auth', status: 401 });
    await expect(
      listActiveAgents({
        tenantId: 't1',
        fetchImpl: async () => new Response('no', { status: 403 }),
      }),
    ).rejects.toMatchObject({ kind: 'forbidden', status: 403 });
    await expect(
      listActiveAgents({
        tenantId: 't1',
        fetchImpl: async () => new Response('no', { status: 500 }),
      }),
    ).rejects.toMatchObject({ kind: 'server', status: 500 });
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
                config: { description: '날씨 조회' },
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
    expect(mcps[0].description).toBe('날씨 조회');
  });
});

describe('mcp tool card helpers', () => {
  it('classifies personal vs public and falls back description', () => {
    expect(
      isPersonalMcpTool({
        id: '1',
        name: 'slack',
        version: '1',
        status: 'active',
        kind: 'mcp',
        visibility: 'private',
      }),
    ).toBe(true);
    expect(
      isPersonalMcpTool({
        id: '2',
        name: 'weather',
        version: '1',
        status: 'active',
        kind: 'mcp',
        visibility: 'tenant',
      }),
    ).toBe(false);
    expect(
      mcpToolDescription({
        id: '3',
        name: 'tavily',
        version: '1',
        status: 'active',
        kind: 'mcp',
      }),
    ).toBe('tavily MCP 연동');
  });
});

describe('createCreateAgentSource', () => {
  it('sends tools as server-level {server, version} refs', async () => {
    let sent: Record<string, unknown> | null = null;
    const res = await createCreateAgentSource({
      tenantId: 't1',
      fetchImpl: async (_input, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            source: {
              id: 's1',
              kind: 'agent',
              name: 'a',
              version: '0.0.1',
              status: 'draft',
            },
          }),
          { status: 201 },
        );
      },
      body: {
        name: 'a',
        version: '0.0.1',
        temperature: 0.3,
        tools: [{ server: 'weather', version: '1' }],
      },
    });
    expect(res.ok).toBe(true);
    const config = (sent as unknown as { config: Record<string, unknown> })
      .config;
    expect(config.tools).toEqual([{ server: 'weather', version: '1' }]);
    expect(config.temperature).toBe(0.3);
  });

  it('keeps overlay_id on tool refs when present', async () => {
    let sent: Record<string, unknown> | null = null;
    await createCreateAgentSource({
      tenantId: 't1',
      fetchImpl: async (_input, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({ source: { id: 's1', kind: 'agent', name: 'a', version: '0.0.1', status: 'draft' } }),
          { status: 201 },
        );
      },
      body: {
        name: 'a',
        version: '0.0.1',
        tools: [{ server: 'notion', version: '1', overlay_id: 'ov-1' }, { server: 'weather', version: '1' }],
      },
    });
    const config = (sent as unknown as { config: Record<string, unknown> }).config;
    expect(config.tools).toEqual([
      { server: 'notion', version: '1', overlay_id: 'ov-1' },
      { server: 'weather', version: '1' },
    ]);
  });

  it('stores tools: [] when none are selected (invoke treats missing key as legacy mcp_tool)', async () => {
    let sent: Record<string, unknown> | null = null;
    await createCreateAgentSource({
      tenantId: 't1',
      fetchImpl: async (_input, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ source: { id: 's1' } }), {
          status: 201,
        });
      },
      body: { name: 'a', version: '0.0.1', tools: [] },
    });
    const config = (sent as unknown as { config: Record<string, unknown> })
      .config;
    expect(config.tools).toEqual([]);
    expect('display_name' in config).toBe(false);
  });

  it('stores the user-facing name in config.display_name (bundle-identity.md §2.1)', async () => {
    let sent: Record<string, unknown> | null = null;
    await createCreateAgentSource({
      tenantId: 't1',
      fetchImpl: async (_input, init) => {
        sent = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ source: { id: 's1' } }), {
          status: 201,
        });
      },
      body: { name: 'agent-1a2b3c4d', displayName: '회의록 도우미', version: '0.0.1' },
    });
    const body = sent as unknown as { name: string; config: Record<string, unknown> };
    expect(body.name).toBe('agent-1a2b3c4d');
    expect(body.config.display_name).toBe('회의록 도우미');
  });
});
