import { describe, expect, it } from 'vitest';
import {
  ApiError,
  apiErrorFromHttp,
  apiErrorFromNetwork,
  apiErrorFromStatus,
  toastMessageForApiError,
  userMessageForApiError,
} from './api-error';

describe('apiErrorFromStatus', () => {
  it('classifies 401 as auth', () => {
    const e = apiErrorFromStatus(401);
    expect(e).toBeInstanceOf(ApiError);
    expect(e.kind).toBe('auth');
    expect(e.status).toBe(401);
  });

  it('classifies 403 as forbidden', () => {
    expect(apiErrorFromStatus(403).kind).toBe('forbidden');
  });

  it('classifies 5xx as server', () => {
    expect(apiErrorFromStatus(503).kind).toBe('server');
  });
});

describe('apiErrorFromHttp', () => {
  it('reads body error code', async () => {
    const e = await apiErrorFromHttp(
      new Response(JSON.stringify({ error: 'acl_denied' }), { status: 403 }),
    );
    expect(e.kind).toBe('forbidden');
    expect(e.message).toBe('acl_denied');
  });
});

describe('userMessageForApiError', () => {
  it('maps invalid_credentials for login UX', () => {
    expect(
      userMessageForApiError(apiErrorFromStatus(401, 'invalid_credentials')),
    ).toMatch(/비밀번호/);
  });

  it('maps disabled', () => {
    expect(
      userMessageForApiError(apiErrorFromStatus(403, 'disabled')),
    ).toMatch(/비활성화/);
  });

  it('maps store:* without leaking code', () => {
    const msg = userMessageForApiError(
      apiErrorFromStatus(500, 'store:select'),
    );
    expect(msg).toMatch(/인증 서버/);
    expect(msg).not.toMatch(/store:select/);
  });

  it('prompts re-login on bare 401', () => {
    expect(userMessageForApiError(apiErrorFromStatus(401))).toMatch(/로그인/);
  });

  it('mentions permission on 403', () => {
    expect(userMessageForApiError(apiErrorFromStatus(403))).toMatch(/권한/);
  });

  it('mentions server on 5xx', () => {
    expect(userMessageForApiError(apiErrorFromStatus(500))).toMatch(/서버/);
  });

  it('network copy', () => {
    expect(userMessageForApiError(apiErrorFromNetwork(new Error('fail')))).toMatch(
      /네트워크/,
    );
  });

  it('toastMessageForApiError aliases userMessageForApiError', () => {
    const e = apiErrorFromStatus(401, 'invalid_credentials');
    expect(toastMessageForApiError(e)).toBe(userMessageForApiError(e));
  });
});
