import { describe, expect, it } from 'vitest';
import {
  filterAgents,
  matchesGalleryFilter,
  sortAgents,
  visibilityPreview,
  firstRegisteredAgent,
} from './acl-filters';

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

describe('sortAgents', () => {
  const rows = [
    { id: 'b', name: '나 에이전트', version: '1' },
    { id: 'a', name: '가 에이전트', version: '1' },
    { id: 'c', name: 'Zeta', version: '1' },
  ];

  it('registered keeps API order without createdAt (copy, not in place)', () => {
    const out = sortAgents(rows, 'registered', new Set());
    expect(out.map((r) => r.id)).toEqual(['b', 'a', 'c']);
    expect(out).not.toBe(rows);
  });

  it('registered = oldest createdAt first; undated rows last in API order', () => {
    const dated = [
      { id: 'new', name: 'research-agent', version: '2-nodejs', createdAt: 300 },
      { id: 'x', name: 'z-undated', version: '1' },
      { id: 'old', name: 'research-agent', version: '1-nodejs', createdAt: 100 },
      { id: 'mid', name: 'research-agent', version: '1-python', createdAt: 200 },
    ];
    expect(sortAgents(dated, 'registered', new Set()).map((r) => r.id)).toEqual(['old', 'mid', 'new', 'x']);
    expect(firstRegisteredAgent(dated)?.id).toBe('old');
    expect(firstRegisteredAgent([])).toBeUndefined();
  });

  it('name sorts ko-locale', () => {
    expect(sortAgents(rows, 'name', new Set()).map((r) => r.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('favorite floats starred, stable otherwise', () => {
    expect(sortAgents(rows, 'favorite', new Set(['c'])).map((r) => r.id)).toEqual([
      'c',
      'b',
      'a',
    ]);
  });
});

describe('visibilityPreview', () => {
  it('describes who can see the agent', () => {
    expect(visibilityPreview('private')).toBe('나만 볼 수 있습니다.');
    expect(visibilityPreview('group')).toBe('소속 그룹 구성원이 볼 수 있습니다.');
    expect(visibilityPreview('tenant')).toBe('같은 테넌트의 모든 사용자가 볼 수 있습니다.');
  });
});
