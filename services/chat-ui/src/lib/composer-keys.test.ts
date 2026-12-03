import { describe, expect, it } from 'vitest';
import { isImeComposingKey, shouldSendOnEnter } from './composer-keys';

describe('composer-keys IME Enter', () => {
  it('sends on plain Enter', () => {
    expect(
      shouldSendOnEnter({ key: 'Enter', shiftKey: false, keyCode: 13 }),
    ).toBe(true);
  });

  it('does not send on Shift+Enter', () => {
    expect(
      shouldSendOnEnter({ key: 'Enter', shiftKey: true, keyCode: 13 }),
    ).toBe(false);
  });

  it('does not send while nativeEvent.isComposing (Hangul confirm)', () => {
    expect(
      shouldSendOnEnter({
        key: 'Enter',
        shiftKey: false,
        keyCode: 13,
        nativeEvent: { isComposing: true },
      }),
    ).toBe(false);
    expect(
      isImeComposingKey({
        key: 'Enter',
        shiftKey: false,
        nativeEvent: { isComposing: true },
      }),
    ).toBe(true);
  });

  it('does not send when keyCode is 229 (Safari IME)', () => {
    expect(
      shouldSendOnEnter({ key: 'Enter', shiftKey: false, keyCode: 229 }),
    ).toBe(false);
  });

  it('ignores non-Enter keys', () => {
    expect(
      shouldSendOnEnter({ key: 'a', shiftKey: false, keyCode: 65 }),
    ).toBe(false);
  });
});
