/** "아이디 저장" — tenant + username in localStorage. Never stores a password. */

export const REMEMBER_LOGIN_KEY = 'aura.chat.login.remember';

export type RememberedLogin = { tenantId: string; username: string };

function store(storage?: Storage | null): Storage | null {
  return storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
}

export function loadRememberedLogin(
  storage?: Storage | null,
): RememberedLogin | null {
  const s = store(storage);
  if (!s) return null;
  try {
    const raw = s.getItem(REMEMBER_LOGIN_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<RememberedLogin>;
    if (typeof v.tenantId !== 'string' || typeof v.username !== 'string') {
      return null;
    }
    return { tenantId: v.tenantId, username: v.username };
  } catch {
    return null;
  }
}

export function saveRememberedLogin(
  v: RememberedLogin,
  storage?: Storage | null,
): void {
  store(storage)?.setItem(
    REMEMBER_LOGIN_KEY,
    JSON.stringify({ tenantId: v.tenantId.trim(), username: v.username.trim() }),
  );
}

export function clearRememberedLogin(storage?: Storage | null): void {
  store(storage)?.removeItem(REMEMBER_LOGIN_KEY);
}
