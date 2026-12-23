import { Check, Clock, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  DECISION_LABEL,
  RISK_LABEL,
  decisionError,
  parseArgs,
  type HitlStatus,
  type ToolApproval,
  type ToolRisk,
} from '@/lib/tool-approval';
import { cn } from '@/lib/utils';

export type DecisionPayload = {
  decision: 'approve' | 'edit' | 'reject';
  args?: Record<string, unknown>;
  comment?: string;
};

const RISK_STYLE: Record<ToolRisk, string> = {
  low: 'bg-[#F0F0F0] text-[var(--aura-chat-muted)]',
  medium: 'bg-[#EEF1FE] text-[var(--aura-chat-accent)]',
  high: 'bg-[#FEF9C3] text-[var(--aura-chat-ink)]',
  critical: 'bg-[#FEE2E2] text-[var(--aura-chat-danger)]',
};

const BUTTON = 'rounded-md border px-3 py-1.5 font-medium disabled:cursor-default disabled:opacity-50';

/** One line left in the thread once a request is decided (and in reopened conversations). */
export function ApprovalResult({ status, tool, argsHash }: { status: HitlStatus; tool?: string; argsHash?: string }) {
  if (status === 'pending') return null;
  const ran = status === 'approved' || status === 'edited';
  const Icon = ran ? Check : status === 'expired' ? Clock : X;
  return (
    <p className="inline-flex max-w-full items-center gap-1.5 text-xs text-[var(--aura-chat-muted)]">
      <Icon className={cn('size-3.5 shrink-0', ran && 'text-[var(--aura-chat-success)]')} aria-hidden />
      <span className="truncate">
        {tool ? <span className="font-medium text-[var(--aura-chat-ink)]">{tool}</span> : '도구 실행'} · {DECISION_LABEL[status]}
      </span>
      {argsHash ? <code className="text-[10px] text-[var(--aura-chat-tertiary)]">{argsHash}</code> : null}
    </p>
  );
}

function Remaining({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.ceil((until - now) / 1000));
  // This clock may be off, so it never locks the buttons: the Gateway decides what is too late.
  return (
    <span className="ml-auto shrink-0 tabular-nums text-[11px] text-[var(--aura-chat-muted)]">
      {s > 0 ? `${s}초 남음` : '마감 시간 지남'}
    </span>
  );
}

/** The platform asks before a tool runs (hitl-approval.md §4.2). */
export function ApprovalCard({
  approval,
  active,
  onDecide,
}: {
  approval: ToolApproval;
  /** false = the run is over: nobody is waiting for the answer. */
  active: boolean;
  onDecide?: (payload: DecisionPayload) => Promise<void>;
}) {
  const original = JSON.stringify(approval.args, null, 2);
  const [text, setText] = useState(original);
  const [editing, setEditing] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [comment, setComment] = useState('');
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const edited = editing ? parseArgs(text) : null;

  async function decide(payload: DecisionPayload) {
    if (!onDecide) return;
    setSent(true);
    setError(null);
    try {
      await onDecide(payload);
    } catch (err) {
      setError(decisionError(err) ?? '결정을 보내지 못했습니다. 다시 시도해 주세요.');
      setSent(false);
    }
  }

  const disabled = !active || sent || !onDecide;
  return (
    <div
      role="group"
      aria-label={`${approval.server} ${approval.tool} 실행 승인`}
      className="w-full max-w-xl rounded-xl border border-[var(--aura-chat-warning)] bg-white p-3 text-left text-xs text-[var(--aura-chat-ink)] shadow-[var(--shadow-2)]"
    >
      <div className="flex items-center gap-2">
        <span className="break-keep text-sm font-semibold">이 도구를 실행할까요?</span>
        <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium', RISK_STYLE[approval.risk])}>
          위험도 {RISK_LABEL[approval.risk]}
        </span>
        {active && approval.expiresAt != null ? <Remaining until={approval.expiresAt} /> : null}
      </div>
      <p className="mt-1 break-all">
        <span className="font-medium">{approval.tool}</span>
        <span className="text-[var(--aura-chat-muted)]">
          {' '}
          · {approval.server}@{approval.version} · 요청한 에이전트 {approval.agent}
        </span>
      </p>
      {editing ? (
        <>
          <textarea
            aria-label="실행할 입력값(JSON)"
            aria-invalid={edited == null}
            className="mt-2 h-36 w-full rounded border border-[var(--aura-chat-border-strong)] bg-white p-2 font-mono text-[11px]"
            value={text}
            disabled={disabled}
            onChange={(e) => setText(e.target.value)}
          />
          {edited == null ? (
            <p className="text-[11px] text-[var(--aura-chat-danger)]">JSON 객체 형식이 아닙니다.</p>
          ) : null}
        </>
      ) : (
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-[var(--aura-chat-bg)] p-2 text-[11px]">
          {original}
        </pre>
      )}
      {rejecting ? (
        <input
          aria-label="거부 이유"
          className="mt-2 h-8 w-full rounded border border-[var(--aura-chat-border-strong)] bg-white px-2"
          placeholder="거부 이유 (선택 · 에이전트에게 전달돼요)"
          maxLength={500}
          value={comment}
          disabled={disabled}
          onChange={(e) => setComment(e.target.value)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-[var(--aura-chat-danger)]">
          {error}
        </p>
      ) : null}
      {!active ? (
        <p className="mt-2 text-[var(--aura-chat-muted)]">대화가 끝나 더 이상 결정할 수 없습니다.</p>
      ) : (
        <div className="mt-3 flex flex-wrap gap-2">
          {rejecting ? (
            <>
              <button
                type="button"
                disabled={disabled}
                className={cn(BUTTON, 'border-[var(--aura-chat-danger)] bg-[#FEE2E2] text-[var(--aura-chat-danger)]')}
                onClick={() => void decide({ decision: 'reject', ...(comment.trim() ? { comment: comment.trim() } : {}) })}
              >
                거부하기
              </button>
              <button type="button" disabled={disabled} className={cn(BUTTON, 'border-[var(--aura-chat-border-strong)] bg-white')} onClick={() => setRejecting(false)}>
                뒤로
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                disabled={disabled || (editing && edited == null)}
                className={cn(BUTTON, 'border-[var(--aura-chat-success)] bg-[#DCFCE7]')}
                onClick={() => void decide(editing && edited ? { decision: 'edit', args: edited } : { decision: 'approve' })}
              >
                {editing ? '수정한 값으로 실행' : '승인'}
              </button>
              {approval.editable ? (
                <button
                  type="button"
                  disabled={disabled}
                  className={cn(BUTTON, 'border-[var(--aura-chat-border-strong)] bg-white')}
                  onClick={() => {
                    setText(original);
                    setEditing(!editing);
                  }}
                >
                  {editing ? '수정 취소' : '수정'}
                </button>
              ) : null}
              <button
                type="button"
                disabled={disabled}
                className={cn(BUTTON, 'border-[var(--aura-chat-danger)] bg-white text-[var(--aura-chat-danger)]')}
                onClick={() => setRejecting(true)}
              >
                거부
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
