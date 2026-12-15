import { describe, expect, it } from 'vitest';
import { formatMessageTime, formatRelativeTime } from './time-format';

const now = new Date('2026-12-15T12:00:00+09:00').getTime();

describe('formatRelativeTime', () => {
  it('under a minute → 방금 전', () => {
    expect(formatRelativeTime('2026-12-15T11:59:40+09:00', now)).toBe('방금 전');
  });

  it('minutes / hours / days', () => {
    expect(formatRelativeTime('2026-12-15T11:55:00+09:00', now)).toBe('5분 전');
    expect(formatRelativeTime('2026-12-15T06:00:00+09:00', now)).toBe('6시간 전');
    expect(formatRelativeTime('2026-12-12T12:00:00+09:00', now)).toBe('3일 전');
  });

  it('a week or older → date', () => {
    expect(formatRelativeTime('2026-11-30T12:00:00+09:00', now)).toBe('2026. 11. 30.');
  });

  it('future timestamps (clock skew) read as 방금 전', () => {
    expect(formatRelativeTime('2026-12-15T12:03:00+09:00', now)).toBe('방금 전');
  });

  it('missing or invalid → empty', () => {
    expect(formatRelativeTime(undefined, now)).toBe('');
    expect(formatRelativeTime('nope', now)).toBe('');
  });
});

describe('formatMessageTime', () => {
  it('ko date with 오전/오후 and zero-padded clock', () => {
    const d = new Date(2026, 11, 11, 17, 4);
    expect(formatMessageTime(d.getTime())).toBe('2026. 12. 11. 오후 05:04');
    const m = new Date(2026, 0, 2, 0, 30);
    expect(formatMessageTime(m.getTime())).toBe('2026. 1. 2. 오전 12:30');
  });
});
