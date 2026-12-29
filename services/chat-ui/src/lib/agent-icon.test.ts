import { describe, expect, it } from 'vitest';
import {
  AGENT_ICONS,
  agentIcon,
  agentIconUrl,
  normalizeAgentIcon,
} from './agent-icon';
import { agentIconForHistory } from './agent-version';
import { createAgentFormFingerprint } from './create-agent-form';
import { createCreateAgentSource, listActiveAgents } from './sources';

const assets = Object.keys(import.meta.glob('../assets/icons/agent/card/*.svg')).map((p) =>
  p.split('/').pop()!.replace('.svg', ''),
);

describe('agent icon', () => {
  it('allows exactly the bundled card icons', () => {
    expect(AGENT_ICONS.map((i) => i.id).sort()).toEqual(assets.sort());
    expect(new Set(AGENT_ICONS.map((i) => agentIconUrl(i.id))).size).toBe(13);
  });

  it('falls back to default', () => {
    for (const v of [undefined, null, '', 'nope', 'chart.svg', 'https://x.test/a.svg', '<svg/>', 3, 'toString']) {
      expect(normalizeAgentIcon(v)).toBe('default');
    }
    expect(normalizeAgentIcon('presentaion')).toBe('presentaion');
    expect(agentIcon({})).toBe('default');
    expect(agentIcon({ icon: 'news' })).toBe('news');
    expect(agentIcon({ config: { icon: 'hr' } })).toBe('hr');
  });

  it('reads the list summary', async () => {
    const row = { kind: 'agent', version: '1', status: 'active' };
    const list = await listActiveAgents({
      tenantId: 't',
      fetchImpl: async () =>
        Response.json({
          sources: [
            { ...row, id: 'a', name: 'a', icon: 'email' },
            { ...row, id: 'b', name: 'b', icon: 'bogus' },
          ],
        }),
    });
    expect(list.map(agentIcon)).toEqual(['email', 'default']);
  });

  it('stores only the stem', async () => {
    const stored: unknown[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      stored.push(body.config.icon);
      return Response.json({ source: { ...body, id: 'x' } }, { status: 201 });
    }) as typeof fetch;
    for (const icon of ['report', undefined, 'data:image/svg+xml,x']) {
      await createCreateAgentSource({ tenantId: 't', fetchImpl, body: { name: 'n', version: '1', icon } });
    }
    expect(stored).toEqual(['report', 'default', 'default']);
  });

  it('makes the form dirty when only the icon changes', () => {
    const f = { goal: 'g', instructions: 'i', temperature: 1, tools: [], visibility: 'private' };
    expect(createAgentFormFingerprint({ ...f, icon: 'chart' })).not.toBe(createAgentFormFingerprint(f));
    expect(createAgentFormFingerprint({ ...f, icon: 'default' })).toBe(createAgentFormFingerprint(f));
  });

  it('finds the icon for History rows', () => {
    const base = { status: 'active', kind: 'agent' };
    const iconOf = agentIconForHistory([
      { ...base, id: 'd', name: 'a', version: '0', ephemeral: true, icon: 'file' },
      { ...base, id: '1', name: 'a', version: '2', icon: 'chart' },
      { ...base, id: '2', name: 'b', version: '2', icon: 'hr' },
      { ...base, id: '3', name: 'b', version: '1', icon: 'edit' },
    ]);
    expect(iconOf('a', '2')).toBe('chart');
    expect(iconOf('a', '1')).toBe('chart');
    expect(iconOf('b', '1')).toBe('edit');
    expect(iconOf('gone', '1')).toBe('default');
  });
});
