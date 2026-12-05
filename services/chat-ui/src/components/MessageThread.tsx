import { useEffect, useRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { A2uiSurfaceView } from '@/components/A2uiSurface';
import type { AgUiContentPart } from '@/lib/ag-ui-client';
import { cn } from '@/lib/utils';

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: AgUiContentPart[];
};

function textOf(parts: AgUiContentPart[]): string {
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('');
}

export type MessageThreadProps = {
  messages: ChatMessage[];
  busy: boolean;
  emptyHint?: string;
  onA2uiAction?: (surfaceId: string, payload: unknown) => void;
  onHitlResume?: (interruptId: string) => void;
};

export function MessageThread({
  messages,
  busy,
  emptyHint = 'Start a conversation with the selected agent.',
  onA2uiAction,
  onHitlResume,
}: MessageThreadProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, busy]);

  if (!messages.length) {
    return (
      <section className="flex min-h-[280px] flex-1 items-center justify-center px-4 text-sm text-neutral-500">
        {emptyHint}
      </section>
    );
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
      {messages.map((m) => {
        const text = textOf(m.content);
        const tools = m.content.filter((p) => p.type === 'tool-call');
        const a2uis = m.content.filter((p) => p.type === 'a2ui');
        const hitls = m.content.filter((p) => p.type === 'hitl');
        return (
          <article
            key={m.id}
            className={cn(
              'msg-enter max-w-[85%] border-b border-neutral-200/80 pb-3',
              m.role === 'user' ? 'ml-auto text-right' : 'mr-auto text-left',
            )}
          >
            <div className="mb-1 text-[11px] uppercase tracking-wide text-neutral-500">
              {m.role}
            </div>
            {m.role === 'user' ? (
              <div className="whitespace-pre-wrap text-sm text-neutral-900">
                {text}
              </div>
            ) : (
              <div className="prose prose-sm max-w-none text-left text-neutral-900 prose-pre:bg-neutral-900 prose-pre:text-neutral-50">
                {text ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
                ) : busy ? (
                  <span className="text-neutral-400">…</span>
                ) : null}
              </div>
            )}
            {tools.map((p) =>
              p.type === 'tool-call' ? (
                <div
                  key={p.toolCallId}
                  className={cn(
                    'mt-2 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs',
                    p.status === 'running' &&
                      'border-amber-300 bg-amber-50 text-amber-900',
                    p.status === 'complete' &&
                      'border-emerald-300 bg-emerald-50 text-emerald-900',
                    p.status === 'error' &&
                      'border-red-300 bg-red-50 text-red-800',
                  )}
                >
                  {p.toolName}: {p.status}
                </div>
              ) : null,
            )}
            {a2uis.map((p, i) =>
              p.type === 'a2ui'
                ? p.surfaces.map((s) => (
                    <A2uiSurfaceView
                      key={`${m.id}-a2ui-${i}-${s.surfaceId}`}
                      surface={s}
                      onAction={onA2uiAction}
                    />
                  ))
                : null,
            )}
            {hitls.map((p) =>
              p.type === 'hitl' ? (
                <button
                  key={p.interruptId}
                  type="button"
                  className="mt-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs text-amber-900"
                  onClick={() => onHitlResume?.(p.interruptId)}
                >
                  Resume HITL ({p.interruptId || 'interrupt'})
                </button>
              ) : null,
            )}
          </article>
        );
      })}
      <div ref={bottomRef} />
    </section>
  );
}
