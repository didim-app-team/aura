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

/** Wire `error` codes → Korean UX (login · password · catalog toasts). */
const WIRE_COPY: Record<string, string> = {
  invalid_credentials:
    '테넌트·사용자 이름 또는 비밀번호가 올바르지 않습니다.',
  unauthorized: '로그인이 필요합니다. 다시 로그인해 주세요.',
  disabled: '계정이 비활성화되어 있습니다. 관리자에게 문의하세요.',
  forbidden: '권한이 없습니다. 관리자에게 문의하거나 계정을 확인해 주세요.',
  acl_denied: '권한이 없습니다. 관리자에게 문의하거나 계정을 확인해 주세요.',
  'bad_request:same_password':
    '새 비밀번호는 현재 비밀번호와 달라야 합니다.',
  'bad_request:current_password': '현재 비밀번호를 입력해 주세요.',
  'bad_request:new_password': '새 비밀번호를 입력해 주세요.',
  login_invalid_response: '로그인 응답이 올바르지 않습니다. 다시 시도해 주세요.',
};

function copyForWireCode(code: string): string | null {
  const key = code.trim();
  if (!key) return null;
  if (WIRE_COPY[key]) return WIRE_COPY[key];
  if (key.startsWith('bad_request:')) {
    return '입력값을 확인해 주세요.';
  }
  if (key.startsWith('empty_field:')) {
    return '필수 항목을 모두 입력해 주세요.';
  }
  if (key.startsWith('store:')) {
    return '인증 서버 오류입니다. 잠시 후 다시 시도해 주세요.';
  }
  return null;
}

/**
 * Single user-facing copy for ApiError / Error / unknown.
 * Login · password forms · ErrorToast all use this.
 */
export function userMessageForApiError(err: unknown): string {
  const e =
    err instanceof ApiError
      ? err
      : err instanceof Error
        ? new ApiError('client', null, err.message)
        : new ApiError('client', null, 'request_failed');

  const fromWire = copyForWireCode(e.message);
  if (fromWire) return fromWire;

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
      // Avoid leaking raw wire codes / English snake_case to the UI.
      if (/^[a-z0-9_.:-]+$/i.test(e.message) && e.message.includes('_')) {
        return '요청에 실패했습니다. 입력값을 확인하거나 잠시 후 다시 시도해 주세요.';
      }
      return e.message || '요청에 실패했습니다.';
  }
}

/** @deprecated alias — use {@link userMessageForApiError} */
export function toastMessageForApiError(err: unknown): string {
  return userMessageForApiError(err);
}
