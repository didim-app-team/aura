/** `409 source_in_use` from POST /v1/sources/:id/retire — agents still pinning that version. */
export type RetireDependent = {
  id: string;
  tenant_id: string | null;
  name: string;
  version: string;
  display_name: string | null;
};

/** Dependents list when the body is a `source_in_use` refusal, else null. */
export function parseSourceInUse(body: unknown): RetireDependent[] | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { error?: unknown; dependents?: unknown };
  if (b.error !== 'source_in_use' || !Array.isArray(b.dependents)) return null;
  return b.dependents
    .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object')
    .map((d) => ({
      id: String(d.id ?? ''),
      tenant_id: d.tenant_id == null ? null : String(d.tenant_id),
      name: String(d.name ?? ''),
      version: String(d.version ?? ''),
      display_name:
        typeof d.display_name === 'string' && d.display_name ? d.display_name : null,
    }));
}

/** `Notion 비서 (notion-assistant@1)` · tenant suffix when it is another tenant's agent. */
export function formatRetireDependent(d: RetireDependent, currentTenant?: string): string {
  const ref = `${d.name}@${d.version}`;
  const label = d.display_name ? `${d.display_name} (${ref})` : ref;
  return d.tenant_id && currentTenant && d.tenant_id !== currentTenant
    ? `${label} · tenant ${d.tenant_id}`
    : label;
}
