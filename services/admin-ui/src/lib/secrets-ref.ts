/** Overlay secrets_ref helpers — k8s:secret/<name> only for picker UX. */

export const SECRETS_REF_PREFIX = 'k8s:secret/';

export const SECRETS_REF_PLACEHOLDER = 'k8s:secret/aura-naver-search';

export const SECRETS_REF_FORMAT_HINT =
  'Pick a managed Secret or type k8s:secret/<name>. Values are write-only (etcd at rest).';

const NAME_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export function toSecretsRef(name: string): string {
  return `${SECRETS_REF_PREFIX}${name.trim()}`;
}

/** Extract Secret name from k8s:secret/<name>; null if not that scheme. */
export function parseSecretsRefName(ref: string): string | null {
  const raw = (ref || '').trim();
  if (!raw.startsWith(SECRETS_REF_PREFIX)) return null;
  const name = raw.slice(SECRETS_REF_PREFIX.length).trim();
  if (!name || name.includes('/') || !NAME_RE.test(name)) return null;
  return name;
}

export function isValidSecretName(name: string): boolean {
  const n = (name || '').trim();
  return n.length > 0 && n.length <= 253 && NAME_RE.test(n);
}

export type SecretListItem = {
  name: string;
  keys: string[];
  secrets_ref: string;
};
