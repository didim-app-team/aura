import { describe, expect, it } from 'vitest';
import {
  changeAgent,
  changeSummary,
  editErrorMessage,
  impactNotice,
  isAgentContentValid,
  isStaleEditError,
  loadAgentVersions,
  lockedReason,
  sameAgentContent,
  type AgentContent,
} from './agent-edit';
import { activeAgentVersion, collapseReplacedAgents, latestAgentVersion } from './agent-version';
import { listActiveAgents, type AgentSource } from './sources';

const content: AgentContent = { displayName: '봇', goal: '목표', instructions: '지시', icon: 'chart' };
const wire = { display_name: '봇', goal: '목표', instructions: '지시', icon: 'chart' };
const agent: AgentSource = { id: 'v2', name: 'bot', version: '2', status: 'active', kind: 'agent', runtime: 'python' };

function server(status: number, body: unknown) {
  const calls: { url: string; body?: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> });
    return Response.json(body, { status });
  }) as typeof fetch;
  return { calls, opts: { tenantId: 't', principalId: 'me', fetchImpl } };
}

describe('agent edit', () => {
  it('requires the same fields as creating', () => {
    expect(isAgentContentValid(content)).toBe(true);
    for (const k of ['displayName', 'goal', 'instructions']) expect(isAgentContentValid({ ...content, [k]: '  ' })).toBe(false);
    expect(sameAgentContent(content, { ...content, goal: ' 목표 ' })).toBe(true);
    expect(sameAgentContent(content, { ...content, icon: 'file' })).toBe(false);
  });

  it('loads the draft and the history', async () => {
    const s = server(200, {
      source: {},
      versions: {
        editable: true, shared: true, draft_ttl_days: 7,
        draft: { id: 'd', saved_at: 'a', expires_at: 'b', ...wire },
        history: [
          { id: 'v2', version: '2', revision: 2, deployed_at: 't2', current: true, changed: ['goal', 'icon'], restored_from: 'v1', ...wire },
          { id: 'v1', version: '1', revision: 1, deployed_at: 't1', current: false, changed: [], restored_from: null, ...wire },
        ],
      },
    });
    const v = await loadAgentVersions({ ...s.opts, sourceId: 'v2' });
    expect(s.calls[0].url).toBe('/v1/sources/v2?include=versions');
    expect(s.calls[0].headers['x-aura-principal-id']).toBe('me');
    if (!v?.editable) throw new Error('not editable');
    expect(v.shared).toBe(true);
    expect(v.draft).toEqual({ ...content, id: 'd', savedAt: 'a', expiresAt: 'b' });
    expect(changeSummary(v.history[0], v.history)).toBe('v1에서 복원 · 목표, 아이콘 변경');
    expect(changeSummary(v.history[1], v.history)).toBe('처음 배포');
  });

  it('explains why an agent cannot be edited', async () => {
    const s = server(200, { source: {}, versions: { editable: false, reason: 'not_owner' } });
    expect(await loadAgentVersions({ ...s.opts, sourceId: 'v2' })).toEqual({ editable: false, reason: 'not_owner' });
    expect(lockedReason('not_owner')).toContain('소유자');
    expect(lockedReason('admin_settings')).toContain('관리자');
    expect(await loadAgentVersions({ ...server(200, { source: {} }).opts, sourceId: 'v2' })).toBeNull();
    expect(await loadAgentVersions({ ...server(500, {}).opts, sourceId: 'v2' })).toBeNull();
  });

  it('sends only the editable fields', async () => {
    const s = server(201, { source: { id: 'v3', name: 'bot', version: '3', status: 'active', config: { ...wire, replaces: ['v2'] } } });
    const res = await changeAgent({ ...s.opts, agent, change: { action: 'deploy', content: { ...content, goal: ' 목표 ' } } });
    expect(s.calls[0].body).toEqual({
      kind: 'agent', name: 'bot', entrypoint: 'aura:createAgent', runtime: 'python', inherit_from: 'v2',
      inherit_change: { action: 'deploy', ...wire },
    });
    expect(res).toMatchObject({ ok: true, agent: { id: 'v3', version: '3', displayName: '봇', goal: '목표', replaces: ['v2'] } });
    await changeAgent({ ...s.opts, agent, change: { action: 'save', content } });
    await changeAgent({ ...s.opts, agent, change: { action: 'discard' } });
    await changeAgent({ ...s.opts, agent, change: { action: 'restore', restoreFrom: 'v1' } });
    expect(s.calls.slice(1).map((c) => c.body!.inherit_change)).toEqual([
      { action: 'save', ...wire }, { action: 'discard' }, { action: 'restore', restore_from: 'v1' },
    ]);
  });

  it('reports a stale base', async () => {
    const res = await changeAgent({ ...server(409, { error: 'inherit_superseded' }).opts, agent, change: { action: 'discard' } });
    expect(res).toEqual({ ok: false, error: 'inherit_superseded' });
    expect(isStaleEditError('inherit_superseded')).toBe(true);
    expect(isStaleEditError('x')).toBe(false);
    expect(editErrorMessage('inherit_superseded')).toContain('최신');
  });

  it('tells how conversations are affected', () => {
    expect(impactNotice(false)).toContain('다음 메시지');
    expect(impactNotice(false)).not.toContain('다른 사용자');
    expect(impactNotice(true)).toContain('다른 사용자');
  });
});

describe('continuing on the replacing version', () => {
  const row = (id: string, extra: object = {}) => ({ id, kind: 'agent', name: 'bot', version: id, status: 'active', owner_principal_id: 'o', ...extra });
  const load = (sources: object[]) =>
    listActiveAgents({ tenantId: 't', fetchImpl: async () => Response.json({ sources }) }).then(collapseReplacedAgents);

  it('follows the replacement over an unrelated newer version', async () => {
    const list = await load([row('side'), row('v2', { replaces: ['v1'] }), row('v1', { status: 'retired' })]);
    expect(activeAgentVersion(list, 'bot', 'v1')).toBe('v2');
  });

  it('moves on from a replaced version that is still active', async () => {
    const list = await load([row('side'), row('v2', { replaces: ['v1'] }), row('v1')]);
    expect(activeAgentVersion(list, 'bot', 'v1')).toBe('v2');
  });

  it('rereads the list before sending', async () => {
    const stale = await load([row('v1')]);
    const s = server(200, { sources: [row('v2', { replaces: ['v1'] }), row('v1', { status: 'retired' })] });
    const next = await latestAgentVersion({ ...s.opts, agents: stale, name: 'bot', version: 'v1' });
    expect(next.version).toBe('v2');
    expect(next.agents?.map((a) => a.id)).toEqual(['v2']);
    expect(await latestAgentVersion({ ...server(500, {}).opts, agents: stale, name: 'bot', version: 'v1' })).toEqual({ version: 'v1', agents: null });
  });
});
