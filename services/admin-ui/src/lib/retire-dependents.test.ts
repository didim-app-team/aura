import { describe, expect, it } from 'vitest';
import { formatRetireDependent, parseSourceInUse } from './retire-dependents';

const T = '11111111-1111-4111-8111-111111111111';

describe('parseSourceInUse', () => {
  it('reads dependents from a source_in_use body', () => {
    expect(
      parseSourceInUse({
        error: 'source_in_use',
        dependents: [
          { id: 'a', tenant_id: T, name: 'notion-assistant', version: 1, display_name: 'Notion 비서' },
          null,
        ],
      }),
    ).toEqual([
      { id: 'a', tenant_id: T, name: 'notion-assistant', version: '1', display_name: 'Notion 비서' },
    ]);
  });

  it('returns null for any other body', () => {
    expect(parseSourceInUse({ error: 'status_not_active' })).toBeNull();
    expect(parseSourceInUse({ error: 'source_in_use' })).toBeNull();
    expect(parseSourceInUse(null)).toBeNull();
  });
});

describe('formatRetireDependent', () => {
  const d = { id: 'a', tenant_id: T, name: 'lead', version: '2', display_name: null };

  it('shows name@version, with the display name first when set', () => {
    expect(formatRetireDependent(d, T)).toBe('lead@2');
    expect(formatRetireDependent({ ...d, display_name: '리서치' }, T)).toBe('리서치 (lead@2)');
  });

  it('marks agents of another tenant (platform rows)', () => {
    expect(formatRetireDependent(d, 'other')).toBe(`lead@2 · tenant ${T}`);
  });
});
