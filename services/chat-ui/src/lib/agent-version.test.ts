import { describe, expect, it } from 'vitest';
import { heroAgent } from './agent-name';
import { activeAgentVersion, canReplaceAgentIcon, collapseReplacedAgents, replaceAgentIcon } from './agent-version';
import { listActiveAgents, type AgentSource } from './sources';

const a = (name: string, version: string): AgentSource => ({
  id: `${name}@${version}`,
  name,
  version,
  status: 'active',
  kind: 'agent',
});

describe('activeAgentVersion', () => {
  const agents = [a('notion 에이전트', '0.0.1-new'), a('research-agent', '2-nodejs'), a('research-agent', '1-nodejs')];

  it('keeps an active version', () => {
    expect(activeAgentVersion(agents, 'research-agent', '1-nodejs')).toBe('1-nodejs');
  });

  it('moves a retired version to the newest active one with the same name', () => {
    expect(activeAgentVersion(agents, 'notion 에이전트', '0.0.1-old')).toBe('0.0.1-new');
    expect(activeAgentVersion(agents, 'research-agent', '0-gone')).toBe('2-nodejs');
  });

  it('leaves it alone when nothing matches or the list is not loaded', () => {
    expect(activeAgentVersion(agents, 'deleted', '1')).toBe('1');
    expect(activeAgentVersion([], 'notion 에이전트', '0.0.1-old')).toBe('0.0.1-old');
  });
});

describe('replaced versions', () => {
  const row = (id: string, day: number, extra: Partial<AgentSource> = {}): AgentSource => ({
    ...a('bot', id),
    id,
    ownerPrincipalId: 'me',
    createdAt: `2026-12-0${day}T00:00:00Z`,
    ...extra,
  });
  const v1 = row('v1', 1);
  const v2 = row('v2', 5, { replaces: ['v1'] });
  const other = row('o', 3, { name: 'other' });

  it('leaves unrelated versions of one name alone', () => {
    const list = [row('x', 2), row('y', 1)];
    expect(collapseReplacedAgents(list)).toEqual(list);
  });

  it('shows one card', () => {
    const list = collapseReplacedAgents([v2, v1, other]);
    expect(list.map((x) => x.id)).toEqual(['v2', 'o']);
    expect(list[0].replacedIds).toEqual(['v1']);
    expect(activeAgentVersion(list, 'bot', 'v1')).toBe('v2');
  });

  it('keeps the registration time after the old version is retired', async () => {
    const wire = (id: string, day: number, extra: object) => ({
      id, kind: 'agent', name: 'bot', version: id, status: 'active', owner_principal_id: 'me',
      created_at: `2026-12-0${day}T00:00:00Z`, ...extra,
    });
    const list = collapseReplacedAgents(
      await listActiveAgents({
        tenantId: 't',
        fetchImpl: async () =>
          Response.json({ sources: [wire('v2', 5, { replaces: ['v1'] }), wire('v1', 1, { status: 'retired' })] }),
      }),
    );
    expect(list).toHaveLength(1);
    expect(list[0].replacedIds).toEqual([]);
    expect(heroAgent([other, ...list])?.id).toBe('v2');
  });

  it('ignores a claim on another agent', () => {
    const list = [row('v2', 5, { replaces: ['o'] }), other];
    expect(collapseReplacedAgents(list).map((x) => x.id)).toEqual(['v2', 'o']);
  });

  it('continues a conversation on the published version, not a draft', () => {
    expect(activeAgentVersion([row('d', 6, { ephemeral: true }), v2], 'bot', 'v1')).toBe('v2');
  });

  it('allows changes only for plain published built-in agents', () => {
    const full = row('v1', 1, { entrypoint: 'aura:createAgent', runtime: 'nodejs', visibility: 'group' });
    expect(canReplaceAgentIcon(full)).toBe(true);
    for (const extra of [{ entrypoint: 'main:f' }, { ephemeral: true }, { visibility: 'global' as const }, { hasBundleExtras: true }]) {
      expect(canReplaceAgentIcon({ ...full, ...extra })).toBe(false);
    }
  });

  function server(fail: Record<string, string> = {}) {
    const calls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const path = url.replace('/v1', '');
      calls.push(path);
      const body = init.body ? JSON.parse(String(init.body)) : {};
      bodies.push(body);
      const err = fail[path];
      if (err) return Response.json({ error: err, dependents: [] }, { status: 409 });
      return Response.json({ source: { ...body, id: 'new', status: 'pending' } });
    }) as typeof fetch;
    return { calls, bodies, opts: { tenantId: 't', principalId: 'me', fetchImpl } };
  }
  const current = row('v2', 5, { runtime: 'python', replaces: ['v1'], replacedIds: ['v1'] });

  it('creates, activates, then retires the older versions', async () => {
    const s = server();
    const res = await replaceAgentIcon({ ...s.opts, agent: current, icon: 'chart' });
    expect(res).toMatchObject({ ok: true, agent: { id: 'new', name: 'bot' } });
    expect(s.calls).toEqual(['/sources', '/sources/new/activate', '/sources/v2/retire', '/sources/v1/retire']);
    expect(s.bodies[0]).toMatchObject({ name: 'bot', runtime: 'python', ephemeral: false, inherit_from: 'v2', config: { icon: 'chart' } });
  });

  it('succeeds when an older version is still in use', async () => {
    const s = server({ '/sources/v2/retire': 'source_in_use' });
    expect((await replaceAgentIcon({ ...s.opts, agent: current, icon: 'chart' })).ok).toBe(true);
  });

  it('keeps the current version when the new one fails', async () => {
    for (const path of ['/sources', '/sources/new/activate']) {
      const s = server({ [path]: 'inherit_unsupported' });
      expect(await replaceAgentIcon({ ...s.opts, agent: current, icon: 'chart' })).toEqual({ ok: false, error: 'inherit_unsupported' });
      expect(s.calls.some((c) => c.endsWith('/retire'))).toBe(false);
    }
  });
});
