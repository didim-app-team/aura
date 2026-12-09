import { describe, expect, it } from 'vitest';
import {
  ApiError,
  apiErrorFromHttp,
  apiErrorFromNetwork,
  apiErrorFromStatus,
  toastMessageForApiError,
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

describe('toastMessageForApiError', () => {
  it('prompts re-login on 401', () => {
    expect(toastMessageForApiError(apiErrorFromStatus(401))).toMatch(/로그인/);
  });

  it('mentions permission on 403', () => {
    expect(toastMessageForApiError(apiErrorFromStatus(403))).toMatch(/권한/);
  });

  it('mentions server on 5xx', () => {
    expect(toastMessageForApiError(apiErrorFromStatus(500))).toMatch(/서버/);
  });

  it('network copy', () => {
    expect(toastMessageForApiError(apiErrorFromNetwork(new Error('fail')))).toMatch(
      /네트워크/,
    );
  });
});
