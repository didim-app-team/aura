import { describe, expect, it } from 'vitest';
import {
  STORAGE_KEY,
  defaultSettings,
  formatChatError,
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
  it('returns lab defaults when storage empty', () => {
    expect(loadSettings(memoryStorage())).toEqual(defaultSettings());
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
    expect(loadSettings(store)).toEqual(saved);
  });

  it('falls back on malformed storage', () => {
    const store = memoryStorage({ [STORAGE_KEY]: '{not-json' });
    expect(loadSettings(store)).toEqual(defaultSettings());
    expect(parseSettings({ tenantId: '' })).toEqual(defaultSettings());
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
