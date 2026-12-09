import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import {
  changePasswordLocal,
  clearSession,
  loadSession,
  loginLocal,
  parseAuthMode,
  resolveApiBearer,
  saveSession,
  SESSION_KEY,
} from './auth-session';

describe('auth-session', () => {
  it('parseAuthMode normalizes modes', () => {
    expect(parseAuthMode({ mode: 'OIDC', oauth2_path: '/oauth2/start' })).toEqual({
      mode: 'oidc',
      oidcExchange: false,
      oauth2Path: '/oauth2/start',
    });
    expect(parseAuthMode({ mode: 'local' }).mode).toBe('local');
    expect(parseAuthMode({ mode: 'bypass' }).mode).toBe('bypass');
    expect(parseAuthMode({}).mode).toBe('local');
  });

  it('save/load/clear session roundtrip', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    } as Storage;
    saveSession(
      {
        token: 't',
        tenantId: 'tid',
        principalId: 'pid',
        exp: 1,
        username: 'alice',
      },
      storage,
    );
    expect(store.has(SESSION_KEY)).toBe(true);
    expect(loadSession(storage)?.principalId).toBe('pid');
    clearSession(storage);
    expect(loadSession(storage)).toBeNull();
  });

  it('loginLocal posts and maps response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        token: 'jwt',
        tenant_id: 'tid',
        principal_id: 'user-a',
        exp: 99,
      }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const out = await loginLocal({
      tenantId: 'tid',
      username: 'alice',
      password: 'pw',
    });
    expect(out).toEqual({
      token: 'jwt',
      tenantId: 'tid',
      principalId: 'user-a',
      exp: 99,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/auth/login',
      expect.objectContaining({ method: 'POST' }),
    );
    vi.unstubAllGlobals();
  });

  it('changePasswordLocal sends Bearer JWT', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true }),
    });
    vi.stubGlobal('fetch', fetchMock);
    await changePasswordLocal({
      token: 'jwt',
      currentPassword: 'old',
      newPassword: 'new',
    });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.headers).toMatchObject({
      authorization: 'Bearer jwt',
    });
    vi.unstubAllGlobals();
  });

  it('loginLocal throws ApiError with wire code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: 'invalid_credentials' }), {
          status: 401,
        }),
      ),
    );
    await expect(
      loginLocal({ tenantId: 't', username: 'u', password: 'p' }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      kind: 'auth',
      message: 'invalid_credentials',
    } satisfies Partial<ApiError>);
    vi.unstubAllGlobals();
  });

  it('resolveApiBearer prefers session token', () => {
    expect(
      resolveApiBearer({
        session: { token: 'jwt', tenantId: 't', principalId: 'p' },
        adminBearer: 'ops',
      }),
    ).toBe('jwt');
    expect(
      resolveApiBearer({ session: null, adminBearer: 'ops' }),
    ).toBe('ops');
  });
});
