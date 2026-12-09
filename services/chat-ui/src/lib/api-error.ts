/** HTTP list/catalog errors — never collapse to empty [] for auth/server failures. */

export type ApiErrorKind = 'auth' | 'forbidden' | 'server' | 'client' | 'network';

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number | null;

  constructor(kind: ApiErrorKind, status: number | null, message: string) {
    super(message);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
  }
}

export function apiErrorFromStatus(
  status: number,
  bodyError?: string,
): ApiError {
  const detail = bodyError?.trim();
  if (status === 401) {
    return new ApiError(
      'auth',
      401,
      detail || 'unauthorized',
    );
  }
  if (status === 403) {
    return new ApiError(
      'forbidden',
      403,
      detail || 'forbidden',
    );
  }
  if (status >= 500) {
    return new ApiError(
      'server',
      status,
      detail || `server_error:${status}`,
    );
  }
  return new ApiError(
    'client',
    status,
    detail || `request_failed:${status}`,
  );
}

export async function apiErrorFromHttp(res: Response): Promise<ApiError> {
  let code: string | undefined;
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error.trim()) {
      code = body.error.trim();
    }
  } catch {
    /* ignore non-json */
  }
  return apiErrorFromStatus(res.status, code);
}

export function apiErrorFromNetwork(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  return new ApiError(
    'network',
    null,
    err instanceof Error ? err.message : 'network_error',
  );
}

/** User-facing toast copy — distinguishes auth / forbidden / 5xx / empty-ok. */
export function toastMessageForApiError(err: unknown): string {
  const e =
    err instanceof ApiError
      ? err
      : err instanceof Error
        ? new ApiError('client', null, err.message)
        : new ApiError('client', null, 'request_failed');

  switch (e.kind) {
    case 'auth':
      return '로그인이 필요합니다. 다시 로그인해 주세요.';
    case 'forbidden':
      return '권한이 없습니다. 관리자에게 문의하거나 계정을 확인해 주세요.';
    case 'server':
      return `서버 오류입니다 (${e.status ?? '5xx'}). 잠시 후 다시 시도해 주세요.`;
    case 'network':
      return '네트워크 오류입니다. 연결을 확인해 주세요.';
    default:
      return e.message || '요청에 실패했습니다.';
  }
}
