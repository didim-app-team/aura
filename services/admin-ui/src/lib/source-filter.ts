export type SourceFilter = { status: string; kind: string; name: string };

/** Sources list filter: exact status/kind, case-insensitive partial name. Empty = no filter. */
export function filterSources<T extends { status: string; kind: string; name: string }>(
  rows: T[],
  { status, kind, name }: SourceFilter
): T[] {
  const needle = name.trim().normalize('NFC').toLowerCase();
  return rows.filter(
    (s) =>
      (!status || s.status === status) &&
      (!kind || s.kind === kind) &&
      (!needle || s.name.normalize('NFC').toLowerCase().includes(needle))
  );
}
