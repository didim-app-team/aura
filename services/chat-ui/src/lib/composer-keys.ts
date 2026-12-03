/** Enter-to-send must ignore IME confirm (Hangul/CJK) so the last syllable is not re-inserted after clear. */
export type EnterKeyLike = {
  key: string;
  shiftKey: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean };
  isComposing?: boolean;
};

export function isImeComposingKey(e: EnterKeyLike): boolean {
  return Boolean(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229);
}

/** True when Enter should send (not Shift+Enter, not IME composition confirm). */
export function shouldSendOnEnter(e: EnterKeyLike): boolean {
  if (e.key !== 'Enter' || e.shiftKey) return false;
  if (isImeComposingKey(e)) return false;
  return true;
}
