import { describe, expect, it } from 'vitest';
import {
  createAgentFormFingerprint,
  formFromAgentConfig,
} from './create-agent-form';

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
      createAgentFormFingerprint({ ...base, visibility: 'tenant' }),
    );
  });
});

describe('formFromAgentConfig', () => {
  it('splits the stored system_prompt back into goal + instructions', () => {
    expect(
      formFromAgentConfig({
        goal: '문서 검색',
        system_prompt: '문서 검색\n\n근거와 함께 답한다.',
        temperature: 0.4,
        tools: ['rag'],
        visibility: 'group',
      }),
    ).toEqual({
      goal: '문서 검색',
      instructions: '근거와 함께 답한다.',
      temperature: 0.4,
      tools: ['rag'],
      visibility: 'group',
    });
  });

  it('prompt without goal prefix is kept whole; defaults fill the rest', () => {
    expect(formFromAgentConfig({ system_prompt: 'only prompt' })).toEqual({
      goal: '',
      instructions: 'only prompt',
      temperature: 1,
      tools: [],
      visibility: 'private',
    });
  });

  it('server-level tool refs ({server, version}) prefill by server name', () => {
    expect(
      formFromAgentConfig({
        tools: [{ server: 'rag-search', version: '1' }, 'legacy-name', { nope: 1 }],
      }).tools,
    ).toEqual(['rag-search', 'legacy-name']);
  });

  it('legacy public visibility maps to tenant', () => {
    expect(formFromAgentConfig({ visibility: 'public' }).visibility).toBe('tenant');
  });
});
