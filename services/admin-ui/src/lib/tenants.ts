export type TenantRow = {
  id: string;
  display_name: string | null;
  /** Prompt/response text on trace spans (deploy/docs/agent-observability-phoenix.md §4). */
  capture_content: boolean;
};

export function normalizeTenantList(body: unknown): TenantRow[] {
  const raw = (body as { tenants?: unknown })?.tenants;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') {
        return { id: item, display_name: null, capture_content: false };
      }
      if (item && typeof item === 'object' && typeof (item as TenantRow).id === 'string') {
        const row = item as TenantRow;
        return {
          id: row.id,
          display_name:
            typeof row.display_name === 'string' && row.display_name.trim()
              ? row.display_name.trim()
              : null,
          capture_content: row.capture_content === true,
        };
      }
      return null;
    })
    .filter((t): t is TenantRow => !!t);
}
