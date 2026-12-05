import { describe, expect, it } from 'vitest';
import {
  LAB_SECRETS_REF_PRESETS,
  SECRETS_REF_FORMAT_HINT,
  SECRETS_REF_PLACEHOLDER,
} from './secrets-ref-presets';

describe('secrets-ref-presets', () => {
  it('ships k8s:secret placeholder and lab naver pick', () => {
    expect(SECRETS_REF_PLACEHOLDER).toMatch(/^k8s:secret\//);
    expect(SECRETS_REF_FORMAT_HINT).toContain('k8s:secret');
    expect(LAB_SECRETS_REF_PRESETS.some((p) => p.ref.includes('aura-naver-search'))).toBe(
      true
    );
  });
});
