import { describe, expect, it } from 'vitest';
import { isFrontendToolCallable } from './frontend-tools';

describe('isFrontendToolCallable', () => {
  it('rejects running / missing args / non-tool parts', () => {
    expect(
      isFrontendToolCallable({
        type: 'tool-call',
        status: 'running',
        argsText: '{"q":1}',
      }),
    ).toBe(false);
    expect(
      isFrontendToolCallable({
        type: 'tool-call',
        status: 'complete',
        argsText: '',
      }),
    ).toBe(false);
    expect(isFrontendToolCallable({ type: 'text' })).toBe(false);
  });

  it('accepts complete tool-call with argsText', () => {
    expect(
      isFrontendToolCallable({
        type: 'tool-call',
        status: 'complete',
        argsText: '{}',
      }),
    ).toBe(true);
  });
});
