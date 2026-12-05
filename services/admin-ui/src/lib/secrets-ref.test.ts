import { describe, expect, it } from 'vitest';
import {
  isValidSecretName,
  parseSecretsRefName,
  SECRETS_REF_PLACEHOLDER,
  toSecretsRef,
} from './secrets-ref';

describe('secrets-ref', () => {
  it('formats and parses k8s:secret names', () => {
    expect(toSecretsRef('aura-naver-search')).toBe('k8s:secret/aura-naver-search');
    expect(parseSecretsRefName('k8s:secret/aura-naver-search')).toBe(
      'aura-naver-search'
    );
    expect(parseSecretsRefName('vault:x')).toBeNull();
    expect(parseSecretsRefName('k8s:secret/Bad_Name')).toBeNull();
    expect(SECRETS_REF_PLACEHOLDER).toMatch(/^k8s:secret\//);
    expect(isValidSecretName('aura-lab')).toBe(true);
    expect(isValidSecretName('Bad')).toBe(false);
  });
});
