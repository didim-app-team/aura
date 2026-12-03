import { describe, expect, it, vi } from 'vitest';
import { newId } from './id';

describe('newId', () => {
  it('uses crypto.randomUUID when available', () => {
    const spy = vi
      .spyOn(globalThis.crypto, 'randomUUID')
      .mockReturnValue('11111111-1111-4111-8111-111111111111');
    expect(newId()).toBe('11111111-1111-4111-8111-111111111111');
    spy.mockRestore();
  });

  it('falls back when randomUUID is missing (insecure HTTP)', () => {
    const original = globalThis.crypto.randomUUID;
    // @ts-expect-error simulate non-secure context
    globalThis.crypto.randomUUID = undefined;
    const id = newId();
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    globalThis.crypto.randomUUID = original;
  });
});
