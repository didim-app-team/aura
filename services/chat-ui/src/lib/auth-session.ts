import { z } from 'zod';
import {
  ApiError,
  apiErrorFromHttp,
  apiErrorFromNetwork,
} from '@/lib/api-error';

export const SESSION_KEY = 'aura.chat.session';

export const chatSessionSchema = z.object({
  token: z.string().min(1),
  tenantId: z.string().min(1),
  principalId: z.string().min(1),
  exp: z.number().optional(),
  username: z.string().optional(),
});

export type ChatSession = z.infer<typeof chatSessionSchema>;

export type AuthModeInfo = {
  mode: 'local' | 'oidc' | 'bypass';
  oidcExchange: boolean;
  oauth2Path: string;
};

export type LoginResult = {
  token: string;
  tenantId: string;
  principalId: string;
  exp: number;
};

const authModeSchema = z.object({
  mode: z.string(),
  oidc_exchange: z.boolean().optional(),
  oauth2_path: z.string().optional(),
});

export function parseAuthMode(raw: unknown): AuthModeInfo {
  const parsed = authModeSchema.safeParse(raw);
  if (!parsed.success) {
    return { mode: 'local', oidcExchange: false, oauth2Path: '/oauth2/' };
  }
  const m = parsed.data.mode.trim().toLowerCase();
  const mode: AuthModeInfo['mode'] =
    m === 'oidc' ? 'oidc' : m === 'bypass' ? 'bypass' : 'local';
  return {
    mode,
    oidcExchange: Boolean(parsed.data.oidc_exchange),
    oauth2Path: parsed.data.oauth2_path || '/oauth2/',
  };
}

export async function fetchAuthMode(
  base = '',
): Promise<AuthModeInfo> {
  const res = await fetch(`${base}/auth/mode`, { credentials: 'same-origin' });
  if (!res.ok) {
    return { mode: 'local', oidcExchange: false, oauth2Path: '/oauth2/' };
  }
  return parseAuthMode(await res.json());
}

export function loadSession(
  storage?: Storage | null,
): ChatSession | null {
  const store =
    storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (!store) return null;
  try {
    const raw = store.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = chatSessionSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveSession(
  session: ChatSession,
  storage?: Storage | null,
): ChatSession {
  const store =
    storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  if (store) {
    store.setItem(SESSION_KEY, JSON.stringify(session));
  }
  return session;
}

export function clearSession(storage?: Storage | null): void {
  const store =
    storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  store?.removeItem(SESSION_KEY);
}

export async function loginLocal(opts: {
  tenantId: string;
  username: string;
  password: string;
  base?: string;
}): Promise<LoginResult> {
  let res: Response;
  try {
    res = await fetch(`${opts.base ?? ''}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tenant_id: opts.tenantId.trim(),
        username: opts.username.trim(),
        password: opts.password,
      }),
    });
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
  if (!res.ok) {
    throw await apiErrorFromHttp(res);
  }
  const body = (await res.json()) as {
    token?: string;
    tenant_id?: string;
    principal_id?: string;
    exp?: number;
  };
  if (!body.token || !body.tenant_id || !body.principal_id) {
    throw new ApiError('server', res.status, 'login_invalid_response');
  }
  return {
    token: body.token,
    tenantId: body.tenant_id,
    principalId: body.principal_id,
    exp: Number(body.exp ?? 0),
  };
}

export async function changePasswordLocal(opts: {
  token: string;
  currentPassword: string;
  newPassword: string;
  base?: string;
}): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${opts.base ?? ''}/auth/password`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${opts.token}`,
      },
      body: JSON.stringify({
        current_password: opts.currentPassword,
        new_password: opts.newPassword,
      }),
    });
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
  if (!res.ok) {
    throw await apiErrorFromHttp(res);
  }
}

/** Prefer user JWT session; lab falls back to settings adminBearer. */
export function resolveApiBearer(opts: {
  session: ChatSession | null;
  adminBearer?: string;
}): string | undefined {
  if (opts.session?.token) return opts.session.token;
  const b = opts.adminBearer?.trim();
  return b || undefined;
}

export function logoutPathForMode(mode: AuthModeInfo): string {
  if (mode.mode === 'oidc') return mode.oauth2Path || '/oauth2/';
  if (mode.mode === 'local') return '/chat/';
  return '/auth/';
}

/** `exp` is unix seconds (aura-auth). Missing/0 → never expires client-side. */
export function isSessionExpired(
  session: ChatSession | null,
  nowMs: number = Date.now(),
): boolean {
  if (!session?.exp) return false;
  return session.exp * 1000 <= nowMs;
}

/** ms until `exp` (clamped ≥0) for a logout timer; null when no `exp`. */
export function msUntilSessionExpiry(
  session: ChatSession | null,
  nowMs: number = Date.now(),
): number | null {
  if (!session?.exp) return null;
  return Math.max(0, session.exp * 1000 - nowMs);
}

const GATEWAY_401 = /^(invoke_failed|sse_open_failed|sse_failed|control_failed):401(?::|$)/;

/**
 * 401 on an authenticated call = token expired/revoked (not a login failure).
 * Covers control-admin `ApiError` and gateway `*_failed:401` errors.
 */
export function isAuthExpiredError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 401 && err.message !== 'invalid_credentials';
  }
  if (err instanceof Error) return GATEWAY_401.test(err.message);
  return false;
}
