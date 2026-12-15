import { describe, expect, it } from 'vitest';
import {
  REMEMBER_LOGIN_KEY,
  clearRememberedLogin,
  loadRememberedLogin,
  saveRememberedLogin,
} from './remember-login';

function memStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

describe('remember-login', () => {
  it('round-trips tenant + username only (never a password)', () => {
    const s = memStorage();
    saveRememberedLogin({ tenantId: ' acme ', username: ' kim ' }, s);
    expect(loadRememberedLogin(s)).toEqual({ tenantId: 'acme', username: 'kim' });
    expect(s.getItem(REMEMBER_LOGIN_KEY)).not.toMatch(/password/i);
  });

  it('clear removes the entry', () => {
    const s = memStorage();
    saveRememberedLogin({ tenantId: 'a', username: 'b' }, s);
    clearRememberedLogin(s);
    expect(loadRememberedLogin(s)).toBeNull();
  });

  it('corrupt JSON → null', () => {
    const s = memStorage();
    s.setItem(REMEMBER_LOGIN_KEY, '{oops');
    expect(loadRememberedLogin(s)).toBeNull();
  });
});
