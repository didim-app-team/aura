import { describe, expect, it } from 'vitest';
import { normalizeTenantList } from './tenants';

describe('normalizeTenantList', () => {
  it('accepts object rows and legacy string ids', () => {
    expect(
      normalizeTenantList({
        tenants: [
          { id: '11111111-1111-4111-8111-111111111111', display_name: 'Acme' },
          '22222222-2222-4222-8222-222222222222',
        ],
      })
    ).toEqual([
      { id: '11111111-1111-4111-8111-111111111111', display_name: 'Acme', capture_content: false },
      { id: '22222222-2222-4222-8222-222222222222', display_name: null, capture_content: false },
    ]);
  });

  it('keeps the content-capture opt-in only when it is boolean true', () => {
    expect(
      normalizeTenantList({
        tenants: [
          { id: '11111111-1111-4111-8111-111111111111', display_name: 'A', capture_content: true },
          { id: '22222222-2222-4222-8222-222222222222', display_name: 'B', capture_content: 'true' },
        ],
      }).map((t) => t.capture_content)
    ).toEqual([true, false]);
  });
});
