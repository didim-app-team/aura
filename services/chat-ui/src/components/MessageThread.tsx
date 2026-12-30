import { Check, ChevronDown, Copy, FileText, Image as ImageIcon, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import commentsUrl from '@/assets/icons/agent/chat/comments.svg';
import symbolUrl from '@/assets/icons/agent/logo/symbol.svg';
import { ApprovalCard, ApprovalResult } from '@/components/ApprovalCard';
import { A2uiSurfaceView } from '@/components/A2uiSurface';
import { AnswerSources, CitedMarkdown } from '@/components/AnswerSources';
import { analyzeCitations, copyWithSources, type AnswerSourcesPart } from '@/lib/answer-sources';
import type { AgUiContentPart } from '@/lib/ag-ui-client';
import { formatAttachmentSize } from '@/lib/attachments';
import { formatMessageTime } from '@/lib/time-format';
import { inputErrorFromResult } from '@/lib/my-inputs';
import { cn } from '@/lib/utils';
import { copyText } from '@/lib/clipboard';

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  content: AgUiContentPart[];
  /** epoch ms — assistant header timestamp (omitted for hydrated summaries). */
  createdAt?: number;
  /** Reopened from Chat History — its run is over, so A2UI is view-only. */
  restored?: boolean;
  /** Files sent with a user turn — shown as cards above the bubble. */
  attachments?: SentAttachment[];
};

export type SentAttachment = { name: string; contentType: string; size: number };

function textOf(parts: AgUiContentPart[]): string {
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('');
}

function sourcesOf(parts: AgUiContentPart[]): AnswerSourcesPart | undefined {
  return parts.find((p): p is AnswerSourcesPart => p.type === 'answer-sources');
}

export type MessageThreadProps = {
  messages: ChatMessage[];
  busy: boolean;
  emptyHint?: string;
  /** Replaces the empty state; never part of `messages`. */
  emptyContent?: ReactNode;
  /** messageId → up|down from SoR */
  feedbackByMessage?: Map<string, 'up' | 'down'>;
  onFeedback?: (messageId: string, rating: 'up' | 'down' | null) => void;
  onA2uiAction?: (surfaceId: string, payload: unknown) => void;
  /** Rejects when the Gateway did not take the answer (the approval card shows why). */
  onHitlResume?: (interruptId: string, payload: unknown) => Promise<void>;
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
            void onResume?.(interruptId, parsed).catch(() => {});
          }}
        >
          승인
        </button>
        <button
          type="button"
          className="rounded-md border border-[var(--aura-chat-danger)] bg-[#FEE2E2] px-3 py-1.5 text-[var(--aura-chat-danger)]"
          onClick={() => void onResume?.(interruptId, { rejected: true }).catch(() => {})}
        >
          거절
        </button>
      </div>
    </div>
  );
}

function ToolChip({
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
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(argsText) || result != null;
  const inputHint = inputErrorFromResult(result);
  return (
    <div className="flex w-full flex-col items-start">
      <button
        type="button"
        className={cn(
          'inline-flex max-w-full items-center gap-1.5 rounded-full border bg-white px-3 py-1 text-xs shadow-[var(--shadow-2)]',
          status === 'error'
            ? 'border-[var(--aura-chat-danger)] text-[var(--aura-chat-danger)]'
            : 'border-[var(--aura-chat-border)] text-[var(--aura-chat-ink)]',
          hasDetail ? 'hover:bg-[#F7F7F9]' : 'cursor-default',
        )}
        aria-expanded={hasDetail ? open : undefined}
        title={status === 'error' ? '도구 오류' : undefined}
        onClick={() => hasDetail && setOpen((v) => !v)}
      >
        <span className="truncate">{toolName}</span>
        {status === 'running' ? (
          <span className="tool-dots inline-flex gap-0.5" aria-label="실행 중">
            <span>•</span>
            <span>•</span>
            <span>•</span>
          </span>
        ) : status === 'error' ? (
          <span>· 오류</span>
        ) : status === 'stopped' ? (
          <span className="text-[var(--aura-chat-tertiary)]">· 결과 없음</span>
        ) : null}
        {hasDetail ? (
          <ChevronDown
            className={cn(
              'size-3 shrink-0 text-[var(--aura-chat-tertiary)] transition-transform',
              open && 'rotate-180',
            )}
          />
        ) : null}
      </button>
      {inputHint ? (
        <p className="mt-1 text-[11px] text-[var(--aura-chat-danger)]">
          {inputHint}
        </p>
      ) : null}
      {open && hasDetail ? (
        <div className="mt-1.5 w-full max-w-xl rounded-lg border border-[var(--aura-chat-border)] bg-white px-3 py-2 text-left text-xs text-[var(--aura-chat-ink)]">
          {argsText ? (
            <>
              <div className="mb-0.5 text-[10px] text-[var(--aura-chat-tertiary)]">입력</div>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap text-[11px]">
                {argsText}
              </pre>
            </>
          ) : null}
          {result != null ? (
            <>
              <div className="mb-0.5 mt-2 text-[10px] text-[var(--aura-chat-tertiary)]">결과</div>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[11px]">
                {typeof result === 'string' ? result : JSON.stringify(result, null, 2)}
              </pre>
            </>
          ) : null}
        </div>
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
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(t);
  }, [copied]);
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
        onClick={() => void copyText(text).then((ok) => setCopied(ok ? 'ok' : 'fail'))}
      >
        {copied === 'ok' ? <Check className="size-3" /> : <Copy className="size-3" />}
        {copied === 'ok' ? '복사됨' : copied === 'fail' ? '복사 실패' : '복사'}
      </button>
    </div>
  );
}

export function MessageThread({
  messages,
  busy,
  emptyHint = '에이전트에게 메시지를 보내 어떻게 응답하는지 테스트 해보세요',
  emptyContent,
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
    if (emptyContent) return <>{emptyContent}</>;
    return (
      <section className="flex min-h-[280px] flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-[var(--aura-chat-muted)]">
        <img src={commentsUrl} alt="" className="size-14 opacity-80" />
        <p>{emptyHint}</p>
      </section>
    );
  }

  return (
    <section className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-1 py-2">
        {messages.map((m, index) => {
          const isUser = m.role === 'user';
          if (isUser) {
            const text = textOf(m.content);
            return (
              <article
                key={m.id}
                className="msg-enter ml-auto flex max-w-[85%] flex-col items-end"
              >
                {m.attachments?.length ? (
                  <ul className="mb-1.5 flex flex-wrap justify-end gap-1.5">
                    {m.attachments.map((a, i) => (
                      <li
                        key={`${a.name}:${i}`}
                        className="flex max-w-64 items-center gap-2 rounded-lg border border-[var(--aura-chat-border)] bg-white px-3 py-2 text-left"
                      >
                        {a.contentType.startsWith('image/') ? (
                          <ImageIcon className="size-5 shrink-0 text-[var(--aura-chat-muted)]" />
                        ) : (
                          <FileText className="size-5 shrink-0 text-[var(--aura-chat-muted)]" />
                        )}
                        <span className="min-w-0">
                          <span className="block truncate text-xs font-medium text-[var(--aura-chat-ink)]">
                            {a.name}
                          </span>
                          <span className="block text-[11px] text-[var(--aura-chat-tertiary)]">
                            {formatAttachmentSize(a.size)}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {text ? (
                  <div className="rounded-lg bg-[#E9EAEE] px-4 py-2.5 text-sm leading-relaxed text-[var(--aura-chat-ink)]">
                    <div className="whitespace-pre-wrap">{text}</div>
                  </div>
                ) : null}
              </article>
            );
          }

          const textParts = m.content.filter((p) => p.type === 'text');
          const hasAnyText = textParts.some(
            (p) => p.type === 'text' && p.text.length > 0,
          );
          const showTyping =
            busy &&
            m === messages[messages.length - 1] &&
            !hasAnyText &&
            m.content.every((p) => p.type === 'text' || p.type === 'notice');

          const sources = sourcesOf(m.content);
          const citations = sources
            ? analyzeCitations(textParts.map((p) => (p.type === 'text' ? p.text : '')), sources)
            : null;
          const lastText = textParts.filter((p) => p.type === 'text' && p.text).pop();

          return (
            <article
              key={m.id}
              className="msg-enter mr-auto flex w-full max-w-[85%] flex-col items-start gap-2"
            >
              <div className="flex items-center gap-2 text-[11px] text-[var(--aura-chat-tertiary)]">
                <img src={symbolUrl} alt="" className="size-5" />
                {m.createdAt ? <time>{formatMessageTime(m.createdAt)}</time> : null}
              </div>
              {showTyping ? (
                <div className="tool-dots inline-flex gap-1 py-1 text-sm text-[var(--aura-chat-muted)]" aria-label="응답 대기 중">
                  <span>•</span>
                  <span>•</span>
                  <span>•</span>
                </div>
              ) : null}
              {m.content.map((p, i) => {
                if (p.type === 'text') {
                  if (!p.text && !busy) return null;
                  const mid = p.messageId || `${m.id}:text:${i}`;
                  return (
                    <div key={mid} className="flex w-full flex-col items-start">
                      <div className="w-full text-sm leading-relaxed text-[var(--aura-chat-ink)]">
                        <div className="prose max-w-none text-left">
                          {p.text && sources ? (
                            <CitedMarkdown text={p.text} part={sources} scope={m.id} />
                          ) : p.text ? (
                            <ReactMarkdown remarkPlugins={[remarkGfm]}>
                              {p.text}
                            </ReactMarkdown>
                          ) : (
                            <span className="text-[var(--aura-chat-muted)]">…</span>
                          )}
                        </div>
                      </div>
                      {p.text ? (
                        <FeedbackBar
                          text={sources && citations && p === lastText ? copyWithSources(p.text, sources, citations) : p.text}
                          messageId={mid}
                          vote={feedbackByMessage?.get(mid) ?? null}
                          onFeedback={onFeedback}
                        />
                      ) : null}
                    </div>
                  );
                }
                if (p.type === 'tool-call') {
                  return (
                    <ToolChip
                      key={p.toolCallId}
                      toolName={p.toolName}
                      status={p.status}
                      argsText={p.argsText}
                      result={p.result}
                    />
                  );
                }
                if (p.type === 'answer-sources' && citations) {
                  return (
                    <AnswerSources
                      key={`${m.id}-sources`}
                      part={p}
                      analysis={citations}
                      scope={m.id}
                      earlier={messages.slice(0, index).some((x) => sourcesOf(x.content)?.sources.length)}
                    />
                  );
                }
                if (p.type === 'notice') {
                  return (
                    <p
                      key={`${m.id}-notice-${i}`}
                      role={p.tone === 'error' ? 'alert' : 'status'}
                      className={cn(
                        'w-full rounded-lg border px-3 py-2 text-left text-xs',
                        p.tone === 'error'
                          ? 'border-[var(--aura-chat-danger)] bg-[#FEE2E2] text-[var(--aura-chat-danger)]'
                          : 'border-[var(--aura-chat-border)] bg-[#F7F7F9] text-[var(--aura-chat-muted)]',
                      )}
                    >
                      {p.text}
                    </p>
                  );
                }
                if (p.type === 'a2ui') {
                  return p.surfaces.map((s) => (
                    <div
                      key={`${m.id}-a2ui-${i}-${s.surfaceId}`}
                      className="mt-1 w-full rounded-xl border border-[var(--aura-chat-border)] bg-white p-3 shadow-[var(--shadow-2)]"
                    >
                      <A2uiSurfaceView
                        surface={s}
                        onAction={m.restored ? undefined : onA2uiAction}
                      />
                    </div>
                  ));
                }
                if (p.type === 'hitl') {
                  if (p.status && p.status !== 'pending') {
                    return (
                      <ApprovalResult key={p.interruptId} status={p.status} tool={p.tool} argsHash={p.argsHash} />
                    );
                  }
                  if (p.approval) {
                    return (
                      <ApprovalCard
                        key={p.interruptId}
                        approval={p.approval}
                        active={busy && !m.restored}
                        onDecide={onHitlResume && ((payload) => onHitlResume(p.interruptId, payload))}
                      />
                    );
                  }
                  return (
                    <HitlForm
                      key={p.interruptId}
                      interruptId={p.interruptId}
                      payload={p.payload}
                      onResume={onHitlResume}
                    />
                  );
                }
                return null;
              })}
            </article>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </section>
  );
}
