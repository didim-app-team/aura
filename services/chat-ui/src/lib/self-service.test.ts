import { describe, expect, it, vi } from 'vitest';
import {
  fetchMe,
  listMyGroups,
  logoutChat,
  patchMeDisplayName,
  retireOwnedAgent,
  retireErrorMessage,
  setAgentVisibility,
} from './self-service';

describe('self-service client', () => {
  it('fetches me and groups', async () => {
    const me = await fetchMe({
      tenantId: 't1',
      principalId: 'u1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            principal: {
              principal_id: 'u1',
              display_name: 'User One',
            },
          }),
          { status: 200 },
        ),
    });
    expect(me).toEqual({
      principalId: 'u1',
      displayName: 'User One',
      email: null,
    });

    const groups = await listMyGroups({
      tenantId: 't1',
      principalId: 'u1',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ groups: [{ id: 'g1', name: 'eng' }] }),
          { status: 200 },
        ),
    });
    expect(groups).toEqual([{ id: 'g1', name: 'eng' }]);
  });

  it('patches display name', async () => {
    const patched = await patchMeDisplayName({
      tenantId: 't1',
      principalId: 'u1',
      displayName: 'Alice',
      fetchImpl: async (_input, init) => {
        expect(init?.method).toBe('PATCH');
        expect(JSON.parse(String(init?.body))).toEqual({
          display_name: 'Alice',
        });
        return new Response(
          JSON.stringify({
            principal: { principal_id: 'u1', display_name: 'Alice' },
          }),
          { status: 200 },
        );
      },
    });
    expect(patched?.displayName).toBe('Alice');
  });

  it('sets visibility and retires', async () => {
    const methods: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      methods.push(`${init?.method ?? 'GET'} ${String(input)}`);
      return new Response('{}', { status: 200 });
    };
    expect(
      await setAgentVisibility({
        tenantId: 't1',
        principalId: 'u1',
        sourceId: 's1',
        visibility: 'public',
        fetchImpl,
      }),
    ).toBe(true);
    expect(
      await retireOwnedAgent({
        tenantId: 't1',
        principalId: 'u1',
        sourceId: 's1',
        fetchImpl,
      }),
    ).toEqual({ ok: true });
    expect(methods[0]).toContain('PUT');
    expect(methods[0]).toContain('/sources/s1/visibility');
    expect(methods[1]).toContain('POST');
    expect(methods[1]).toContain('/sources/s1/retire');
  });

  it('retire refused as source_in_use names the agents that pin it', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: 'source_in_use',
          dependents: [
            { id: 'p', tenant_id: 't1', name: 'lead', version: '2', display_name: '리서치 팀장' },
            { id: 'q', tenant_id: 't1', name: 'bot', version: '1', display_name: null },
          ],
        }),
        { status: 409 },
      );
    const res = await retireOwnedAgent({ tenantId: 't1', principalId: 'u1', sourceId: 's1', fetchImpl });
    expect(res).toEqual({
      ok: false,
      error: 'source_in_use',
      dependents: [
        { name: 'lead', version: '2', display_name: '리서치 팀장' },
        { name: 'bot', version: '1', display_name: null },
      ],
    });
    expect(retireErrorMessage(res)).toBe(
      '다른 에이전트가 서브에이전트로 쓰고 있어서 삭제할 수 없어요: 리서치 팀장, bot@1',
    );
  });

  it('other retire failures keep the generic message', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ error: 'status_not_active' }), { status: 409 });
    const res = await retireOwnedAgent({ tenantId: 't1', principalId: 'u1', sourceId: 's1', fetchImpl });
    expect(res).toEqual({ ok: false, error: 'status_not_active' });
    expect(retireErrorMessage(res)).toBe('에이전트를 삭제하지 못했습니다.');
    expect(retireErrorMessage({ ok: true })).toBeNull();
  });

  it('logout clears settings+session and navigates', () => {
    const assign = vi.fn();
    const store = new Map<string, string>([
      ['aura.chat.settings', '{}'],
      ['aura.chat.session', '{}'],
    ]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    });
    vi.stubGlobal('window', { location: { assign } });
    logoutChat({ authPath: '/chat/' });
    expect(store.has('aura.chat.settings')).toBe(false);
    expect(store.has('aura.chat.session')).toBe(false);
    expect(assign).toHaveBeenCalledWith('/chat/');
    vi.unstubAllGlobals();
  });
});
