import { formatApiError } from '@/lib/errors';

export type OverlayCopyRow = {
  principal_id: string;
  config?: Record<string, unknown> | null;
  secrets_ref?: string | null;
};

export type OverlayPutBody = {
  principal_id: string;
  config: Record<string, unknown>;
  secrets_ref: string | null;
};

type ApiLike = {
  get: <T>(path: string) => Promise<{ status: number; body: T }>;
  put: <T>(
    path: string,
    body?: unknown
  ) => Promise<{ status: number; body: T }>;
};

/** Build PUT payloads for overlay copy (skip empty principal). */
export function overlayCopyBodies(
  rows: OverlayCopyRow[]
): Array<{ principal_id: string; body: OverlayPutBody }> {
  const out: Array<{ principal_id: string; body: OverlayPutBody }> = [];
  for (const row of rows || []) {
    const principal_id = (row.principal_id || '').trim();
    if (!principal_id) continue;
    const config =
      row.config && typeof row.config === 'object' && !Array.isArray(row.config)
        ? row.config
        : {};
    out.push({
      principal_id,
      body: {
        principal_id,
        config,
        secrets_ref: row.secrets_ref || null,
      },
    });
  }
  return out;
}

/** Copy overlays from → to via list + PUT. Returns number copied. */
export async function copyOverlaysBetweenSources(
  api: ApiLike,
  fromSourceId: string,
  toSourceId: string
): Promise<number> {
  const from = encodeURIComponent(fromSourceId);
  const to = encodeURIComponent(toSourceId);
  const listed = await api.get<{ overlays?: OverlayCopyRow[] }>(
    `/v1/sources/${from}/overlays`
  );
  if (listed.status >= 400) throw new Error(formatApiError(listed));
  const jobs = overlayCopyBodies(listed.body.overlays || []);
  for (const job of jobs) {
    const put = await api.put(
      `/v1/sources/${to}/overlays/${encodeURIComponent(job.principal_id)}`,
      job.body
    );
    if (put.status >= 400) throw new Error(formatApiError(put));
  }
  return jobs.length;
}
