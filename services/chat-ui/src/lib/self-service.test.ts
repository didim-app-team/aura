import { describe, expect, it, vi } from 'vitest';
import {
  fetchMe,
  listMyGroups,
  logoutChat,
  patchMeDisplayName,
  retireOwnedAgent,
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
    ).toBe(true);
    expect(methods[0]).toContain('PUT');
    expect(methods[0]).toContain('/sources/s1/visibility');
    expect(methods[1]).toContain('POST');
    expect(methods[1]).toContain('/sources/s1/retire');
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
