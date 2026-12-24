import { describe, expect, it } from 'vitest';
import { filterSources } from './source-filter';

const rows = [
  { kind: 'agent', name: 'notion-agent-1a2b3c4d', status: 'active' },
  { kind: 'mcp', name: 'notion', status: 'active' },
  { kind: 'mcp', name: 'notion', status: 'retired' },
  { kind: 'agent', name: '날씨에이전트', status: 'active' },
];
const all = { status: '', kind: '', name: '' };

describe('filterSources', () => {
  it('returns every row when nothing is set (blank name included)', () => {
    expect(filterSources(rows, all)).toHaveLength(4);
    expect(filterSources(rows, { ...all, name: '   ' })).toHaveLength(4);
  });

  it('matches part of the name, ignoring case and outer spaces', () => {
    expect(filterSources(rows, { ...all, name: ' NOTION ' })).toHaveLength(3);
    expect(filterSources(rows, { ...all, name: '날씨' })).toEqual([rows[3]]);
    expect(filterSources(rows, { ...all, name: 'zzz' })).toEqual([]);
  });

  it('finds a source by its display name and by its slug', () => {
    const built = { kind: 'agent', name: 'agent-4aa5ee4d', display_name: '웹리서치 에이전트', status: 'active' };
    expect(filterSources([...rows, built], { ...all, name: '웹리서치' })).toEqual([built]);
    expect(filterSources([...rows, built], { ...all, name: 'agent-4aa5' })).toEqual([built]);
  });

  it('combines with status and kind', () => {
    expect(filterSources(rows, { status: 'active', kind: 'mcp', name: 'notion' })).toEqual([rows[1]]);
  });
});
