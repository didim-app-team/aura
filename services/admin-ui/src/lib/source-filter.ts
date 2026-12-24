export type SourceFilter = { status: string; kind: string; name: string };

/** Sources list filter: exact status/kind, case-insensitive partial name (display name or slug). Empty = no filter. */
export function filterSources<T extends { status: string; kind: string; name: string; display_name?: string }>(
  rows: T[],
  { status, kind, name }: SourceFilter
): T[] {
  const needle = name.trim().normalize('NFC').toLowerCase();
  return rows.filter(
    (s) =>
      (!status || s.status === status) &&
      (!kind || s.kind === kind) &&
      (!needle ||
        [s.name, s.display_name || ''].some((n) => n.normalize('NFC').toLowerCase().includes(needle)))
  );
}
