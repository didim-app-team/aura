import { Copy, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import commentsUrl from '@/assets/icons/agent/chat/comments.svg';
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
  /** messageId → up|down from SoR */
  feedbackByMessage?: Map<string, 'up' | 'down'>;
  onFeedback?: (messageId: string, rating: 'up' | 'down' | null) => void;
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
    <div className="mt-2 rounded-lg border border-[var(--aura-chat-warning)] bg-[#FEF9C3]/60 p-3 text-left text-xs text-[var(--aura-chat-ink)]">
      <div className="mb-1 font-medium">확인 요청</div>
      <div className="mb-2 text-[11px] text-[var(--aura-chat-muted)]">
        {interruptId}
      </div>
      <textarea
        className="mb-2 h-24 w-full rounded border border-[var(--aura-chat-border)] bg-white p-2 font-mono text-[11px]"
        value={edit}
        onChange={(e) => setEdit(e.target.value)}
      />
      <div className="flex gap-2">
        <button
          type="button"
          className="rounded-md border border-[var(--aura-chat-success)] bg-[#DCFCE7] px-3 py-1.5 text-[var(--aura-chat-ink)]"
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
          승인
        </button>
        <button
          type="button"
          className="rounded-md border border-[var(--aura-chat-danger)] bg-[#FEE2E2] px-3 py-1.5 text-[var(--aura-chat-danger)]"
          onClick={() => onResume?.(interruptId, 'reject', { rejected: true })}
        >
          거절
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
        status === 'running' &&
          'border-[var(--aura-chat-warning)] bg-[#FEF9C3]/60 text-[var(--aura-chat-ink)]',
        status === 'complete' &&
          'border-[var(--aura-chat-success)] bg-[#DCFCE7]/60 text-[var(--aura-chat-ink)]',
        status === 'error' &&
          'border-[var(--aura-chat-danger)] bg-[#FEE2E2] text-[var(--aura-chat-danger)]',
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

function FeedbackBar({
  text,
  messageId,
  vote,
  onFeedback,
}: {
  text: string;
  messageId: string;
  vote: 'up' | 'down' | null;
  onFeedback?: MessageThreadProps['onFeedback'];
}) {
  if (!text) return null;
  return (
    <div className="mt-1 flex items-center gap-1">
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--aura-chat-tertiary)] hover:bg-[#F0F0F0]"
        aria-label="좋아요"
        onClick={() => onFeedback?.(messageId, vote === 'up' ? null : 'up')}
      >
        <ThumbsUp
          className={`size-3 ${vote === 'up' ? 'text-[var(--aura-chat-accent)]' : ''}`}
        />
      </button>
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--aura-chat-tertiary)] hover:bg-[#F0F0F0]"
        aria-label="싫어요"
        onClick={() => onFeedback?.(messageId, vote === 'down' ? null : 'down')}
      >
        <ThumbsDown
          className={`size-3 ${vote === 'down' ? 'text-[var(--aura-chat-danger)]' : ''}`}
        />
      </button>
      <button
        type="button"
        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--aura-chat-tertiary)] hover:bg-[#F0F0F0] hover:text-[var(--aura-chat-muted)]"
        onClick={() => void navigator.clipboard?.writeText(text)}
      >
        <Copy className="size-3" />
        복사
      </button>
    </div>
  );
}

export function MessageThread({
  messages,
  busy,
  emptyHint = '에이전트에게 메시지를 보내 어떻게 응답하는지 테스트 해보세요',
  feedbackByMessage,
  onFeedback,
  onA2uiAction,
  onHitlResume,
}: MessageThreadProps) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, busy]);

  if (!messages.length) {
    return (
      <section className="flex min-h-[280px] flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-[var(--aura-chat-muted)]">
        <img src={commentsUrl} alt="" className="size-14 opacity-80" />
        <p>{emptyHint}</p>
      </section>
    );
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-1 py-2">
      {messages.map((m) => {
        const text = textOf(m.content);
        const tools = m.content.filter((p) => p.type === 'tool-call');
        const a2uis = m.content.filter((p) => p.type === 'a2ui');
        const hitls = m.content.filter((p) => p.type === 'hitl');
        const isUser = m.role === 'user';
        return (
          <article
            key={m.id}
            className={cn(
              'msg-enter flex max-w-[85%] flex-col',
              isUser ? 'ml-auto items-end' : 'mr-auto items-start',
            )}
          >
            {!isUser ? (
              <div className="mb-1 text-[11px] text-[var(--aura-chat-muted)]">
                Agent
              </div>
            ) : null}
            <div
              className={cn(
                'rounded-2xl px-4 py-2.5 text-sm leading-relaxed',
                isUser
                  ? 'bg-[var(--aura-chat-accent)] text-white'
                  : 'bg-white text-[var(--aura-chat-ink)] shadow-[var(--shadow-2)]',
              )}
            >
              {isUser ? (
                <div className="whitespace-pre-wrap">{text}</div>
              ) : (
                <div className="prose prose-sm max-w-none text-left prose-pre:bg-neutral-900 prose-pre:text-neutral-50">
                  {text ? (
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {text}
                    </ReactMarkdown>
                  ) : busy ? (
                    <span className="text-[var(--aura-chat-muted)]">…</span>
                  ) : null}
                </div>
              )}
            </div>
            {!isUser && text ? (
              <FeedbackBar
                text={text}
                messageId={m.id}
                vote={feedbackByMessage?.get(m.id) ?? null}
                onFeedback={onFeedback}
              />
            ) : null}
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
                    <div
                      key={`${m.id}-a2ui-${i}-${s.surfaceId}`}
                      className="mt-2 w-full rounded-xl border border-[var(--aura-chat-border)] bg-white p-3 shadow-[var(--shadow-2)]"
                    >
                      <A2uiSurfaceView
                        surface={s}
                        onAction={onA2uiAction}
                      />
                    </div>
                  ))
                : null,
            )}
            {hitls.map((p) =>
              p.type === 'hitl' &&
              p.status !== 'approved' &&
              p.status !== 'rejected' ? (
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
