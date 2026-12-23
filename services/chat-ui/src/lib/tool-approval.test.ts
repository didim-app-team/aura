import { describe, expect, it } from 'vitest';
import { DEFAULT_A2UI_CATALOG } from './a2ui-renderer';
import { applyAgUiEvent, type AgUiContentPart } from './ag-ui-client';
import { restoredContent } from './chat-history';
import { buildToolRefs, createAgentFormFingerprint, formFromAgentConfig } from './create-agent-form';
import { decisionError, loadMcpToolModes, parseArgs, readToolApproval } from './tool-approval';

const value = {
  id: 'i1',
  interrupt_id: 'i1',
  reason: 'tool_call',
  toolCallId: 'c1',
  expiresAt: '2026-12-23T00:01:00.000Z',
  metadata: { server: 'gmail', version: '3', tool: 'send_email', risk: 'high', agent: 'mailer', args: { to: 'a' }, editable: true },
};
const apply = (content: AgUiContentPart[], event: Record<string, unknown>) =>
  applyAgUiEvent(content, event, new Map(), DEFAULT_A2UI_CATALOG).content;

describe('approval request', () => {
  it('becomes a card and closes with the decision', () => {
    let content = apply([], { type: 'CUSTOM', name: 'hitl.request', value });
    expect(content).toMatchObject([
      { type: 'hitl', interruptId: 'i1', status: 'pending', approval: { tool: 'send_email', risk: 'high', args: { to: 'a' } } },
    ]);
    content = apply(content, {
      type: 'CUSTOM',
      name: 'hitl.resolved',
      value: { interrupt_id: 'i1', decision: 'edited', server: 'gmail', tool: 'send_email', args_sha256: 'abcdef0123456789' },
    });
    expect(content).toMatchObject([{ interruptId: 'i1', status: 'edited', argsHash: 'abcdef01' }]);
  });

  it("keeps a bundle's own request as it was", () => {
    const [p] = apply([], { type: 'CUSTOM', name: 'hitl.request', value: { interrupt_id: 'x', payload: { q: 1 } } });
    expect(p).toEqual({ type: 'hitl', interruptId: 'x', payload: { q: 1 }, status: 'pending' });
  });

  it('does not show an unknown grade as harmless', () => {
    expect(readToolApproval({ ...value, metadata: { ...value.metadata, risk: 'constructor' } })?.risk).toBe('high');
  });

  it('is restored from history without a way to answer', () => {
    const [p] = restoredContent('', [{ type: 'hitl', interruptId: 'i1', server: 'gmail', toolName: 'send_email', decision: 'rejected', argsHash: 'abcdef01' }]);
    expect(p).toEqual({ type: 'hitl', interruptId: 'i1', status: 'rejected', tool: 'gmail.send_email', argsHash: 'abcdef01' });
    expect(restoredContent('', [{ type: 'hitl', interruptId: 'i1', decision: '' }])).toEqual([]);
  });

  it('reads edits and refusals', () => {
    expect(parseArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseArgs('[1]')).toBeNull();
    expect(parseArgs('{')).toBeNull();
    expect(decisionError(new Error('control_failed:409'))).toContain('이미 처리');
    expect(decisionError(new Error('control_failed:401'))).toBeNull();
  });
});

describe('builder', () => {
  const mcp = [{ id: 'm1', name: 'gmail', version: '3' }];

  it('stores approvals with the tool ref and reads them back', () => {
    const refs = buildToolRefs(mcp, ['gmail@3'], {}, { 'gmail@3': ['send_email'], 'other@1': ['x'] });
    expect(refs).toEqual([{ server: 'gmail', version: '3', approval_required: ['send_email'] }]);
    expect(formFromAgentConfig({ tools: refs }).approvals).toEqual({ 'gmail@3': ['send_email'] });
    expect(buildToolRefs(mcp, ['gmail@3'], {}, { 'gmail@3': ['*'] })[0].approval_required).toBe('*');
    expect(formFromAgentConfig({ tools: [{ server: 'gmail', version: '3', approval_required: '*' }] }).approvals).toEqual({ 'gmail@3': ['*'] });
    expect(buildToolRefs(mcp, ['gmail@3'], {}, { 'gmail@3': [] })[0]).not.toHaveProperty('approval_required');
  });

  it('a changed approval makes the form dirty', () => {
    const f = { goal: '', instructions: '', temperature: 1, tools: ['gmail@3'], visibility: 'private' };
    expect(createAgentFormFingerprint({ ...f, approvals: { 'gmail@3': ['a'] } })).not.toBe(createAgentFormFingerprint(f));
    expect(createAgentFormFingerprint({ ...f, approvals: { 'gmail@3': [] } })).toBe(createAgentFormFingerprint(f));
  });

  it('joins the tool list with the effective policy', async () => {
    const reply = (bodies: Record<string, unknown>) =>
      (async (url: string) => {
        const key = Object.keys(bodies).find((k) => url.includes(k));
        return new Response(JSON.stringify(key ? bodies[key] : {}), { status: key ? 200 : 503 });
      }) as unknown as typeof fetch;
    const opts = { tenantId: 't' };
    const effective = { status: 'ok', default: { mode: 'auto' }, tools: { send: { mode: 'required' }, drop: { mode: 'odd' } } };
    const list = { tools: [{ name: 'send' }, { name: 'drop' }, { name: 'read' }] };
    const both = await loadMcpToolModes({ ...opts, fetchImpl: reply({ 'mcp-tools': list, effective: { effective } }) }, 'gmail', '3');
    expect(both.tools?.map((t) => [t.name, t.mode])).toEqual([['send', 'required'], ['drop', 'deny'], ['read', 'auto']]);
    const down = await loadMcpToolModes({ ...opts, fetchImpl: reply({}) }, 'gmail', '3');
    expect(down).toEqual({ tools: null, fallback: null });
  });
});
