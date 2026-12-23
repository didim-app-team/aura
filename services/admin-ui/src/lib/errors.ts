type ApiLike = {
  status?: number;
  body?: unknown;
};

function bodyError(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const err = (body as { error?: unknown }).error;
  if (typeof err === 'string' && err.trim()) return err.trim();
  return null;
}

/** Codes whose name alone does not say what to do next. */
const HINTS: Record<string, string> = {
  version_exists:
    'This version is already registered, and its file cannot be replaced. Nothing was changed. Enter a new version number.',
};

/** Human-readable API/UI error — never JSON.stringify dump as primary text. */
export function formatApiError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err.trim()) return err.trim();

  const api = err as ApiLike | null;
  if (api && typeof api === 'object') {
    const code = bodyError(api.body);
    // e.g. which address was refused
    const detail = (api.body as { detail?: unknown } | null)?.detail;
    const about = typeof detail === 'string' && detail ? `: ${detail}` : '';
    if (code && Object.hasOwn(HINTS, code)) return HINTS[code]!;
    if (code && typeof api.status === 'number') return `${code}${about} (${api.status})`;
    if (code) return code;
    if (typeof api.status === 'number') return `request_failed (${api.status})`;
  }

  return 'request_failed';
}
