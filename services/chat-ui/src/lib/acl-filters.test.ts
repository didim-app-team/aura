import { describe, expect, it } from 'vitest';
import {
  filterAgents,
  matchesGalleryFilter,
  sortAgents,
  visibilityPreview,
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

  it('filterAgents searches config.display_name (bundle-identity.md §2.1)', () => {
    const list = filterAgents(
      [
        { ...base, name: 'agent-1a2b3c4d', config: { display_name: '회의록 도우미' } },
        { ...base, id: '2', name: 'News' },
      ],
      'all',
      'u',
      '회의록',
    );
    expect(list.map((a) => a.name)).toEqual(['agent-1a2b3c4d']);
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

  it('registered = oldest first by createdAt, rows without it keep API order', () => {
    const timed = [
      { id: 'n', name: 'notion', version: '1', createdAt: '2026-12-10T00:00:00Z' },
      { id: 'r', name: 'research', version: '1', createdAt: '2026-12-01T00:00:00Z' },
      { id: 'u', name: 'untimed', version: '1' },
    ];
    expect(sortAgents(timed, 'registered', new Set()).map((r) => r.id)).toEqual(['r', 'n', 'u']);
  });

  it('registered keeps API order (copy, not in place)', () => {
    const out = sortAgents(rows, 'registered', new Set());
    expect(out.map((r) => r.id)).toEqual(['b', 'a', 'c']);
    expect(out).not.toBe(rows);
  });

  it('name sorts ko-locale', () => {
    expect(sortAgents(rows, 'name', new Set()).map((r) => r.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('name sorts by display name when set', () => {
    const named = [
      { id: 'x', name: 'zzz-00000000', version: '1', config: { display_name: '가나다' } },
      { id: 'y', name: 'aaa-00000000', version: '1', config: { display_name: '하하' } },
    ];
    expect(sortAgents(named, 'name', new Set()).map((r) => r.id)).toEqual(['x', 'y']);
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
