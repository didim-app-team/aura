import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './clipboard';

type El = { value: string; style: Record<string, string>; setAttribute: () => void; select: () => void; setSelectionRange: () => void };

function fakeDom(execResult: boolean | 'throw') {
  const appended: El[] = [];
  const exec = vi.fn(() => {
    if (execResult === 'throw') throw new Error('nope');
    return execResult;
  });
  const doc = {
    body: {
      appendChild: (el: El) => appended.push(el),
      removeChild: (el: El) => appended.splice(appended.indexOf(el), 1),
    },
    activeElement: null,
    createElement: () =>
      ({ value: '', style: {}, setAttribute() {}, select() {}, setSelectionRange() {} }) as El,
    execCommand: exec,
  };
  vi.stubGlobal('document', doc);
  return { exec, appended };
}

afterEach(() => vi.unstubAllGlobals());

describe('copyText', () => {
  it('uses navigator.clipboard when available (secure context)', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const { exec } = fakeDom(true);
    expect(await copyText('hello')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
    expect(exec).not.toHaveBeenCalled();
  });

  it('falls back to execCommand when clipboard is missing (plain HTTP)', async () => {
    vi.stubGlobal('navigator', {});
    const { exec, appended } = fakeDom(true);
    expect(await copyText('hi')).toBe(true);
    expect(exec).toHaveBeenCalledWith('copy');
    expect(appended).toHaveLength(0);
  });

  it('falls back when writeText rejects, and reports failure', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async () => Promise.reject(new Error('denied'))) } });
    fakeDom('throw');
    expect(await copyText('x')).toBe(false);
  });
});
