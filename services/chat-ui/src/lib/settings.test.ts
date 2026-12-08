import { describe, expect, it } from 'vitest';
import {
  STORAGE_KEY,
  defaultSettings,
  formatChatError,
  isChatLabMode,
  LAB_DEFAULTS,
  loadSettings,
  parseSettings,
  saveSettings,
} from './settings';

function memoryStorage(seed?: Record<string, string>): Storage {
  const map = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('settings', () => {
  const labEnv = { DEV: true } as const;
  const prodEnv = { DEV: false, PROD: true } as const;

  it('isChatLabMode gates DEV and VITE_AURA_CHAT_LAB', () => {
    expect(isChatLabMode(labEnv)).toBe(true);
    expect(isChatLabMode({ VITE_AURA_CHAT_LAB: '1' })).toBe(true);
    expect(isChatLabMode(prodEnv)).toBe(false);
  });

  it('returns lab defaults when storage empty in lab mode', () => {
    expect(loadSettings(memoryStorage(), labEnv)).toEqual(LAB_DEFAULTS);
    expect(defaultSettings(labEnv)).toEqual(LAB_DEFAULTS);
  });

  it('returns empty defaults outside lab mode (no LAB_DEFAULTS)', () => {
    expect(defaultSettings(prodEnv)).toEqual({
      tenantId: '',
      principalId: '',
      adminBearer: '',
    });
    expect(loadSettings(memoryStorage({ [STORAGE_KEY]: '{"tenantId":"x"}' }), prodEnv)).toEqual({
      tenantId: '',
      principalId: '',
      adminBearer: '',
    });
  });

  it('persists and reloads settings', () => {
    const store = memoryStorage();
    const saved = saveSettings(
      {
        tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        principalId: 'user-1',
        adminBearer: 'tok',
      },
      store,
    );
    expect(store.getItem(STORAGE_KEY)).toContain('user-1');
    expect(loadSettings(store, labEnv)).toEqual(saved);
  });

  it('falls back on malformed storage', () => {
    const store = memoryStorage({ [STORAGE_KEY]: '{not-json' });
    expect(loadSettings(store, labEnv)).toEqual(defaultSettings(labEnv));
    expect(parseSettings({ tenantId: '' }, labEnv)).toEqual(defaultSettings(labEnv));
  });

  it('formats gateway errors for humans', () => {
    expect(formatChatError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(
      'Stopped',
    );
    expect(formatChatError(new Error('rate_limited'))).toBe(
      'Rate limited — try again shortly',
    );
    expect(formatChatError(new Error('invoke_failed:502:bad'))).toContain(
      'Invoke failed',
    );
  });
});
