import { describe, expect, it } from 'vitest';
import { agentDisplayName, agentLabelByName, agentSlug } from './agent-name';

describe('agentSlug (bundle-identity.md §2.1)', () => {
  it('keeps an ASCII stem and adds an 8-hex suffix', () => {
    expect(agentSlug('Meeting Notes!', 'abcdef0123')).toBe('meeting-notes-abcdef01');
  });

  it('falls back to agent-<hex> when nothing ASCII is left', () => {
    expect(agentSlug('회의록 도우미', 'deadbeefcafe')).toBe('agent-deadbeef');
    expect(agentSlug('   ', '12345678')).toBe('agent-12345678');
  });

  it('caps the stem length and trims dashes', () => {
    const s = agentSlug(`--${'x'.repeat(80)}--`, '00000000');
    expect(s).toBe(`${'x'.repeat(40)}-00000000`);
  });

  it('is random by default (two users, same display name → different names)', () => {
    expect(agentSlug('helper')).not.toBe(agentSlug('helper'));
    expect(agentSlug('helper')).toMatch(/^helper-[0-9a-f]{8}$/);
  });
});

describe('agentDisplayName', () => {
  it('prefers config.display_name, else name', () => {
    expect(agentDisplayName({ name: 'helper-1a2b3c4d', config: { display_name: '회의록 도우미' } })).toBe(
      '회의록 도우미',
    );
    expect(agentDisplayName({ name: 'research-agent', config: {} })).toBe('research-agent');
    expect(agentDisplayName({ name: 'x', config: { display_name: '  ' } })).toBe('x');
    expect(agentDisplayName({ name: 'x' })).toBe('x');
  });
});

describe('agentLabelByName', () => {
  it('maps slugs to the newest display name and passes unknown names through', () => {
    const label = agentLabelByName([
      { name: 'helper-1', config: { display_name: '도우미' } },
      { name: 'legacy' },
    ]);
    expect(label('helper-1')).toBe('도우미');
    expect(label('legacy')).toBe('legacy');
    expect(label('gone')).toBe('gone');
  });
});
