import { describe, expect, it } from 'vitest';
import {
  HISTORY_MAX_PRIOR,
  buildInvokeMessages,
} from './conversation-history';

const text = (t: string) => ({ type: 'text' as const, text: t });

describe('buildInvokeMessages (AG-UI RunAgentInput.messages)', () => {
  it('sends prior text turns then the current user input', () => {
    expect(
      buildInvokeMessages(
        [
          { role: 'user', content: [text('오늘 날씨')] },
          {
            role: 'assistant',
            content: [text('지역을 '), text('알려주세요')],
          },
        ],
        '서울',
      ),
    ).toEqual([
      { role: 'user', content: '오늘 날씨' },
      { role: 'assistant', content: '지역을 알려주세요' },
      { role: 'user', content: '서울' },
    ]);
  });

  it('skips non-text parts and empty bubbles (pending / tool-only)', () => {
    expect(
      buildInvokeMessages(
        [
          { role: 'user', content: [text('  ')] },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'weather',
                status: 'complete',
              },
            ],
          },
          { role: 'assistant', content: [] },
        ],
        'hi',
      ),
    ).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('keeps only the most recent prior turns', () => {
    const thread = Array.from({ length: 30 }, (_, i) => ({
      role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant',
      content: [text(`m${i}`)],
    }));
    const out = buildInvokeMessages(thread, 'now');
    expect(out).toHaveLength(HISTORY_MAX_PRIOR + 1);
    expect(out[out.length - 2].content).toBe('m29');
    expect(out[out.length - 1]).toEqual({ role: 'user', content: 'now' });
  });

  it('omits the current message when the input is empty (attachments only)', () => {
    expect(
      buildInvokeMessages([{ role: 'user', content: [text('a')] }], ''),
    ).toEqual([{ role: 'user', content: 'a' }]);
  });
});
