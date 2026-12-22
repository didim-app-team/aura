import { describe, expect, it } from 'vitest';
import {
  mcpToolKey,
  toggleMcpToolKey,
  isMcpToolSelected,
  createAgentFormFingerprint,
  formFromAgentConfig,
  buildToolRefs,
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

  it('server-level tool refs ({server, version}) prefill as server@version keys', () => {
    expect(
      formFromAgentConfig({
        tools: [{ server: 'rag-search', version: '1' }, 'legacy-name', { nope: 1 }],
      }).tools,
    ).toEqual(['rag-search@1', 'legacy-name']);
  });

  it('legacy public visibility maps to tenant', () => {
    expect(formFromAgentConfig({ visibility: 'public' }).visibility).toBe('tenant');
  });
});

describe('MCP tool selection keys (same name, different versions)', () => {
  const v1 = { name: 'notion', version: '1' };
  const v2 = { name: 'notion', version: '2' };

  it('keys by name@version so versions stay distinct', () => {
    expect(mcpToolKey(v1)).toBe('notion@1');
    expect(mcpToolKey(v1)).not.toBe(mcpToolKey(v2));
  });

  it('selecting one version selects only that card', () => {
    const sel = toggleMcpToolKey([], v1);
    expect(isMcpToolSelected(sel, v1)).toBe(true);
    expect(isMcpToolSelected(sel, v2)).toBe(false);
  });

  it('selecting another version of the same server replaces the first', () => {
    const sel = toggleMcpToolKey(toggleMcpToolKey(['slack@1'], v1), v2);
    expect(sel).toEqual(['slack@1', 'notion@2']);
  });

  it('toggling a selected version clears it', () => {
    expect(toggleMcpToolKey(['notion@1'], v1)).toEqual([]);
  });

  it('legacy bare-name selection still shows as checked', () => {
    expect(isMcpToolSelected(['notion'], v1)).toBe(true);
  });
});

describe('buildToolRefs', () => {
  const opts = [
    { id: 'n-1', name: 'notion', version: '1' },
    { id: 'w-1', name: 'weather', version: '1' },
    { id: 's-2', name: 'slack', version: '2' },
  ];
  it('adds overlay_id for selected tools that have my overlay', () => {
    expect(
      buildToolRefs(opts, ['notion@1', 'weather@1'], { 'n-1': 'ov-9', 's-2': 'ov-x' }),
    ).toEqual([
      { server: 'notion', version: '1', overlay_id: 'ov-9' },
      { server: 'weather', version: '1' },
    ]);
  });
});

describe('createAgentFormFingerprint overlays', () => {
  it('changes when an overlay id is attached', () => {
    const base = { goal: 'g', instructions: 'i', temperature: 1, tools: ['notion@1'], visibility: 'private' };
    expect(createAgentFormFingerprint(base)).not.toBe(
      createAgentFormFingerprint({ ...base, overlays: { 'n-1': 'ov-9' } }),
    );
  });
});
