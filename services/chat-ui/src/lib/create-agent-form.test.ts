import { describe, expect, it } from 'vitest';
import { createAgentFormFingerprint } from './create-agent-form';

describe('createAgentFormFingerprint', () => {
  it('stable for same logical form (tool order independent)', () => {
    const a = createAgentFormFingerprint({
      goal: ' g ',
      instructions: 'i',
      temperature: 1,
      tools: ['b', 'a'],
      visibility: 'private',
    });
    const b = createAgentFormFingerprint({
      goal: 'g',
      instructions: 'i',
      temperature: 1,
      tools: ['a', 'b'],
      visibility: 'private',
    });
    expect(a).toBe(b);
  });

  it('changes when temperature or prompt changes', () => {
    const base = {
      goal: 'g',
      instructions: 'i',
      temperature: 1,
      tools: [] as string[],
      visibility: 'private',
    };
    expect(createAgentFormFingerprint(base)).not.toBe(
      createAgentFormFingerprint({ ...base, temperature: 1.5 }),
    );
    expect(createAgentFormFingerprint(base)).not.toBe(
      createAgentFormFingerprint({ ...base, instructions: 'i2' }),
    );
  });

  it('changes when tools or visibility change (dirty → new ephemeral)', () => {
    const base = {
      goal: 'g',
      instructions: 'i',
      temperature: 1,
      tools: ['a'] as string[],
      visibility: 'private',
    };
    expect(createAgentFormFingerprint(base)).not.toBe(
      createAgentFormFingerprint({ ...base, tools: ['a', 'b'] }),
    );
    expect(createAgentFormFingerprint(base)).not.toBe(
      createAgentFormFingerprint({ ...base, visibility: 'public' }),
    );
  });
});
