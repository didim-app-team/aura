import { describe, expect, it } from 'vitest';
import { filterAgents, matchesGalleryFilter } from './acl-filters';

const base = {
  id: '1',
  name: 'Alpha',
  version: '1.0.0',
};

describe('acl-filters', () => {
  it('draft filter only ephemeral', () => {
    expect(
      matchesGalleryFilter({ ...base, ephemeral: true }, 'draft', 'u'),
    ).toBe(true);
    expect(matchesGalleryFilter({ ...base }, 'draft', 'u')).toBe(false);
  });

  it('mine matches owner', () => {
    expect(
      matchesGalleryFilter(
        { ...base, ownerPrincipalId: 'u1' },
        'mine',
        'u1',
      ),
    ).toBe(true);
    expect(
      matchesGalleryFilter(
        { ...base, ownerPrincipalId: 'u1' },
        'mine',
        'u2',
      ),
    ).toBe(false);
  });

  it('filterAgents applies search', () => {
    const list = filterAgents(
      [
        { ...base, name: 'Weather', goal: 'forecast' },
        { ...base, id: '2', name: 'News' },
      ],
      'all',
      'u',
      'fore',
    );
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('Weather');
  });

  it('all excludes ephemeral; tenant/group/platform match', () => {
    expect(matchesGalleryFilter({ ...base, ephemeral: true }, 'all', 'u')).toBe(
      false,
    );
    expect(
      matchesGalleryFilter({ ...base, visibility: 'public' }, 'tenant', 'u'),
    ).toBe(true);
    expect(
      matchesGalleryFilter({ ...base, visibility: 'tenant' }, 'tenant', 'u'),
    ).toBe(true);
    expect(
      matchesGalleryFilter({ ...base, visibility: 'private' }, 'tenant', 'u'),
    ).toBe(false);
    expect(
      matchesGalleryFilter({ ...base, visibility: 'group' }, 'group', 'u'),
    ).toBe(true);
    expect(
      matchesGalleryFilter(
        { ...base, catalog: 'platform', visibility: 'global' },
        'platform',
        'u',
      ),
    ).toBe(true);
  });
});
