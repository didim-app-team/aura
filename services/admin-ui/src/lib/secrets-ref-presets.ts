/** @deprecated Prefer `@/lib/secrets-ref` — kept for import compatibility. */
export {
  SECRETS_REF_FORMAT_HINT,
  SECRETS_REF_PLACEHOLDER,
} from './secrets-ref';

/** Lab fallback when `/v1/secrets` is empty (pre-label apply). */
export const LAB_SECRETS_REF_PRESETS = [
  {
    ref: 'k8s:secret/aura-naver-search',
    label: 'aura-naver-search (Naver MCP)',
  },
] as const;
