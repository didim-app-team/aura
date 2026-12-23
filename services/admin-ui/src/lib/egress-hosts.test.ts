import { describe, expect, it } from 'vitest';
import { formatEgressText, parseEgressText } from './egress-hosts';

describe('egress hosts text', () => {
  it('splits on lines, commas and spaces, without duplicates', () => {
    expect(parseEgressText(' a.com\n\nb.com:8443, a.com ')).toEqual(['a.com', 'b.com:8443']);
    expect(parseEgressText('  ')).toEqual([]);
  });

  it('round-trips a saved list', () => {
    expect(formatEgressText(null)).toBe('');
    expect(parseEgressText(formatEgressText(['a.com:443', 'b.com:443']))).toEqual(['a.com:443', 'b.com:443']);
  });
});
