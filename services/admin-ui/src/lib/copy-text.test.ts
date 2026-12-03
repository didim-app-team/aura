import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './copy-text';

describe('copyText', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('uses clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });

    await expect(copyText('uuid-1')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('uuid-1');
  });

  it('falls back to execCommand when clipboard API fails', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const execCommand = vi.fn().mockReturnValue(true);
    const el = {
      value: '',
      style: {} as CSSStyleDeclaration,
      setAttribute: vi.fn(),
      focus: vi.fn(),
      select: vi.fn(),
      setSelectionRange: vi.fn(),
      remove: vi.fn(),
    };
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('document', {
      createElement: vi.fn(() => el),
      body: { appendChild: vi.fn() },
      execCommand,
    });

    await expect(copyText('uuid-2')).resolves.toBe(true);
    expect(el.value).toBe('uuid-2');
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(el.remove).toHaveBeenCalled();
  });

  it('returns false when both strategies fail', async () => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('document', {
      createElement: vi.fn(() => {
        throw new Error('no dom');
      }),
      body: { appendChild: vi.fn() },
      execCommand: vi.fn(),
    });

    await expect(copyText('uuid-3')).resolves.toBe(false);
  });
});
