/** Lab-known secrets_ref quick picks (Overlay UX). Not a live K8s catalog. */

export const SECRETS_REF_PLACEHOLDER = 'k8s:secret/aura-naver-search';

export const SECRETS_REF_FORMAT_HINT =
  'Format: k8s:secret/<name> (lab ns=default). Plaintext secrets forbidden.';

export type SecretsRefPreset = {
  ref: string;
  label: string;
};

/** Curated lab refs — expand when more Secrets are allowlisted. */
export const LAB_SECRETS_REF_PRESETS: SecretsRefPreset[] = [
  {
    ref: 'k8s:secret/aura-naver-search',
    label: 'aura-naver-search (Naver MCP)',
  },
];
