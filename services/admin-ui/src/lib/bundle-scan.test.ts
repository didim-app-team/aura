import { describe, expect, it } from 'vitest';
import { groupFindings, ruleTitle, scanLabel, scanReason, scanTargets, type ScanSummary } from './bundle-scan';

const scan = (o: Partial<ScanSummary>): ScanSummary => ({
  status: 'done', error: null, counts: {}, total: 0, outdated: false, scanned_at: null, ...o,
});

describe('scanLabel', () => {
  it('never shows an unfinished scan as a pass', () => {
    expect(scanLabel(undefined)).toEqual({ text: 'Not scanned', tone: 'none' });
    expect(scanLabel(scan({ status: 'failed', error: 'scan_timeout' }))).toEqual({ text: 'Could not scan', tone: 'unknown' });
    expect(scanLabel(scan({ status: 'incomplete' }))).toEqual({ text: 'Partly scanned', tone: 'unknown' });
    expect(scanLabel(scan({ status: 'incomplete', total: 1 })).text).toBe('1 warning, partly scanned');
  });

  it('counts warnings', () => {
    expect(scanLabel(scan({}))).toEqual({ text: 'No warnings', tone: 'ok' });
    expect(scanLabel(scan({ total: 3 }))).toEqual({ text: '3 warnings', tone: 'warn' });
  });
});

describe('groupFindings', () => {
  it('groups by rule and keeps rules it does not know', () => {
    const f = (rule: string, line: number) => ({ rule, file: 'main.js', line, detail: null });
    const got = groupFindings([f('obfuscated', 1), f('new_rule', 2), f('command_exec', 3), f('obfuscated', 4)]);
    expect(got.map((g) => [g.rule, g.items.length])).toEqual([['command_exec', 1], ['obfuscated', 2], ['new_rule', 1]]);
    expect(ruleTitle('new_rule')).toBe('new_rule');
  });
});

it('explains reasons and falls back to the code', () => {
  expect(scanReason('scan_timeout')).toBe('the scan took too long');
  expect(scanReason('something_new')).toBe('something_new');
  expect(scanReason(null)).toBe('');
});

it('scans this tenant’s active bundles only', () => {
  const s = (id: string, o = {}) => ({ id, runtime: 'nodejs', status: 'active', ...o });
  expect(
    scanTargets([s('a'), s('b', { status: 'retired' }), s('c', { runtime: 'custom' }), s('d', { catalog: 'platform' })]).map((x) => x.id)
  ).toEqual(['a']);
});
