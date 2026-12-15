import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error';
import {
  changePasswordLocal,
  isAuthExpiredError,
  isSessionExpired,
  msUntilSessionExpiry,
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

describe('session expiry', () => {
  const base = { token: 't', tenantId: 'tid', principalId: 'p' };

  it('isSessionExpired compares exp (unix seconds) to now', () => {
    const now = 1_700_000_000_000;
    expect(isSessionExpired({ ...base, exp: 1_700_000_000 - 1 }, now)).toBe(true);
    expect(isSessionExpired({ ...base, exp: 1_700_000_000 }, now)).toBe(true);
    expect(isSessionExpired({ ...base, exp: 1_700_000_100 }, now)).toBe(false);
  });

  it('isSessionExpired treats missing/zero exp as non-expiring', () => {
    expect(isSessionExpired({ ...base }, Date.now())).toBe(false);
    expect(isSessionExpired({ ...base, exp: 0 }, Date.now())).toBe(false);
    expect(isSessionExpired(null, Date.now())).toBe(false);
  });

  it('msUntilSessionExpiry returns null without exp', () => {
    expect(msUntilSessionExpiry({ ...base }, 0)).toBeNull();
    expect(msUntilSessionExpiry({ ...base, exp: 10 }, 4_000)).toBe(6_000);
    expect(msUntilSessionExpiry({ ...base, exp: 10 }, 20_000)).toBe(0);
  });

  it('isAuthExpiredError detects 401 from ApiError and gateway errors', () => {
    expect(isAuthExpiredError(new ApiError('auth', 401, 'unauthorized'))).toBe(true);
    expect(isAuthExpiredError(new Error('invoke_failed:401:{"error":"x"}'))).toBe(true);
    expect(isAuthExpiredError(new Error('invoke_failed:401'))).toBe(true);
    expect(isAuthExpiredError(new Error('sse_open_failed:401'))).toBe(true);
    expect(isAuthExpiredError(new Error('sse_failed:401'))).toBe(true);
    expect(isAuthExpiredError(new Error('control_failed:401'))).toBe(true);
  });

  it('isAuthExpiredError ignores other failures', () => {
    expect(isAuthExpiredError(new ApiError('forbidden', 403, 'forbidden'))).toBe(false);
    expect(isAuthExpiredError(new ApiError('auth', 401, 'invalid_credentials'))).toBe(false);
    expect(isAuthExpiredError(new Error('invoke_failed:4010'))).toBe(false);
    expect(isAuthExpiredError(new Error('invoke_failed:500'))).toBe(false);
    expect(isAuthExpiredError('nope')).toBe(false);
  });
});
