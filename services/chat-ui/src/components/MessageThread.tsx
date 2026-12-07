import { useEffect, useRef, useState } from 'react';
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
  onHitlResume?: (
    interruptId: string,
    decision: 'approve' | 'reject',
    payload?: unknown,
  ) => void;
};

function HitlForm({
  interruptId,
  payload,
  onResume,
}: {
  interruptId: string;
  payload?: unknown;
  onResume?: MessageThreadProps['onHitlResume'];
}) {
  const [edit, setEdit] = useState(
    () => JSON.stringify(payload ?? {}, null, 2),
  );
  return (
    <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-left text-xs text-amber-950">
      <div className="mb-1 font-medium">Human-in-the-loop</div>
      <div className="mb-2 text-[11px] text-amber-800/80">{interruptId}</div>
      <textarea
        className="mb-2 h-24 w-full rounded border border-amber-200 bg-white p-2 font-mono text-[11px]"
        value={edit}
        onChange={(e) => setEdit(e.target.value)}
      />
      <div className="flex gap-2">
        <button
          type="button"
          className="rounded-md border border-emerald-400 bg-emerald-50 px-3 py-1.5 text-emerald-900"
          onClick={() => {
            let parsed: unknown = edit;
            try {
              parsed = JSON.parse(edit);
            } catch {
              /* keep string */
            }
            onResume?.(interruptId, 'approve', parsed);
          }}
        >
          Approve
        </button>
        <button
          type="button"
          className="rounded-md border border-red-300 bg-red-50 px-3 py-1.5 text-red-800"
          onClick={() => onResume?.(interruptId, 'reject', { rejected: true })}
        >
          Reject
        </button>
      </div>
    </div>
  );
}

function ToolCard({
  toolName,
  status,
  argsText,
  result,
}: {
  toolName: string;
  status: string;
  argsText?: string;
  result?: unknown;
}) {
  return (
    <div
      className={cn(
        'mt-2 rounded-lg border px-3 py-2 text-left text-xs',
        status === 'running' && 'border-amber-300 bg-amber-50 text-amber-950',
        status === 'complete' &&
          'border-emerald-300 bg-emerald-50 text-emerald-950',
        status === 'error' && 'border-red-300 bg-red-50 text-red-900',
      )}
    >
      <div className="font-medium">
        {toolName} · {status}
      </div>
      {argsText ? (
        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-[10px] opacity-80">
          {argsText}
        </pre>
      ) : null}
      {result != null ? (
        <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap text-[10px]">
          {typeof result === 'string' ? result : JSON.stringify(result, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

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
      <section className="flex min-h-[280px] flex-1 items-center justify-center px-4 text-sm text-[var(--aura-chat-muted)]">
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
              'msg-enter max-w-[85%] border-b border-[var(--aura-chat-border)] pb-3',
              m.role === 'user' ? 'ml-auto text-right' : 'mr-auto text-left',
            )}
          >
            <div className="mb-1 text-[11px] uppercase tracking-wide text-[var(--aura-chat-muted)]">
              {m.role}
            </div>
            {m.role === 'user' ? (
              <div className="whitespace-pre-wrap text-sm text-[var(--aura-chat-ink)]">
                {text}
              </div>
            ) : (
              <div className="prose prose-sm max-w-none text-left text-[var(--aura-chat-ink)] prose-pre:bg-neutral-900 prose-pre:text-neutral-50">
                {text ? (
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{text}</ReactMarkdown>
                ) : busy ? (
                  <span className="text-[var(--aura-chat-muted)]">…</span>
                ) : null}
              </div>
            )}
            {tools.map((p) =>
              p.type === 'tool-call' ? (
                <ToolCard
                  key={p.toolCallId}
                  toolName={p.toolName}
                  status={p.status}
                  argsText={p.argsText}
                  result={p.result}
                />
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
              p.type === 'hitl' && p.status !== 'approved' && p.status !== 'rejected' ? (
                <HitlForm
                  key={p.interruptId}
                  interruptId={p.interruptId}
                  payload={p.payload}
                  onResume={onHitlResume}
                />
              ) : null,
            )}
          </article>
        );
      })}
      <div ref={bottomRef} />
    </section>
  );
}
