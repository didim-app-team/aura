import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MessageThread, type ChatMessage } from './MessageThread';

const text = (t: string) => ({ type: 'text' as const, text: t });
const tool = {
  type: 'tool-call' as const,
  toolCallId: 'c1',
  toolName: 'weather',
  argsText: '{}',
  status: 'complete' as const,
};

function render(messages: ChatMessage[], votes: Array<[string, 'up' | 'down']> = []) {
  return renderToStaticMarkup(
    <MessageThread
      messages={messages}
      busy={false}
      feedbackByMessage={new Map(votes)}
      onFeedback={() => undefined}
    />,
  );
}
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('MessageThread feedback', () => {
  it('marks the answer whose run was voted on, not the latest one', () => {
    const html = render(
      [
        { id: 'm1', role: 'assistant', content: [text('answer A')], runId: 'run-a' },
        { id: 'm2', role: 'assistant', content: [text('answer B')], runId: 'run-b' },
      ],
      [['turn:run-a', 'down']],
    );
    const [a, b] = html.split('answer B');
    expect(count(a, 'aura-chat-danger')).toBe(1);
    expect(count(b, 'aura-chat-danger')).toBe(0);
  });

  it('offers one vote per answer even when a tool call splits its text', () => {
    const html = render([
      { id: 'm1', role: 'assistant', content: [text('before'), tool, text('after')], runId: 'run-a' },
    ]);
    expect(count(html, 'aria-label="싫어요"')).toBe(1);
    expect(html.indexOf('aria-label="싫어요"')).toBeGreaterThan(html.indexOf('after'));
    expect(count(html, '복사')).toBe(2);
  });

  it('offers no vote when the run is unknown', () => {
    const html = render([{ id: 'm1', role: 'assistant', content: [text('summary')] }]);
    expect(count(html, 'aria-label="싫어요"')).toBe(0);
    expect(count(html, '복사')).toBe(1);
  });
});
