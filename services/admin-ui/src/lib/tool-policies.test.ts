import { describe, expect, it } from 'vitest';
import {
  annotationHints,
  editableRow,
  effectiveFor,
  policyToolNames,
  type ToolPolicyRow,
} from './tool-policies';

const row = (over: Partial<ToolPolicyRow>): ToolPolicyRow => ({
  id: '1',
  server: 'gmail',
  version: null,
  tool: 'send',
  mode: 'required',
  risk: 'high',
  timeout_s: 60,
  scope: 'tenant',
  editable: true,
  ...over,
});

describe('tool policies', () => {
  it('falls back from the tool to * to the default', () => {
    const p = {
      status: 'ok',
      default: { mode: 'auto' as const },
      tools: { send: { mode: 'deny' as const }, '*': { mode: 'required' as const } },
    };
    expect(effectiveFor(p, 'send').mode).toBe('deny');
    expect(effectiveFor(p, 'read').mode).toBe('required');
    expect(effectiveFor({ status: 'ok', tools: {} }, 'read').mode).toBe('auto');
  });

  it('lists * first and keeps tools only a policy names', () => {
    expect(policyToolNames([{ name: 'read' }], [row({ tool: 'gone' }), row({ tool: '*' })])).toEqual([
      '*',
      'gone',
      'read',
    ]);
  });

  it('never offers a platform row or another version for editing', () => {
    const rows = [row({ editable: false, scope: 'platform' }), row({ id: '2', version: '3' })];
    expect(editableRow(rows, 'send', null)).toBeUndefined();
    expect(editableRow(rows, 'send', '3')?.id).toBe('2');
  });

  it('shows only hints the author set to true', () => {
    expect(annotationHints({ name: 'x', annotations: { readOnlyHint: false, destructiveHint: true } })).toEqual([
      'destructive',
    ]);
  });
});
