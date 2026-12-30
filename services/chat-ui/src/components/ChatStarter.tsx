import { useEffect, useRef, useState, type ReactNode } from 'react';
import commentsUrl from '@/assets/icons/agent/chat/comments.svg';
import { Button } from '@/components/ui/button';
import {
  EMPTY_STARTER,
  INTRO_MAX,
  QUESTIONS_MAX,
  QUESTION_MAX,
  chatStarter,
  defaultStarter,
  hasStarter,
  isStarterStale,
  loadStarterDetail,
  starterFor,
  type ChatStarter,
  type StarterDetail,
} from '@/lib/chat-starter';
import { getSource, type AgentSource } from '@/lib/sources';

/**
 * Starter of the version `target`, read apart from the config that feeds the run.
 * `shared` hands over a read already under way for the same id.
 */
export function useChatStarter({
  target,
  name,
  active,
  sessionId,
  tenantId,
  adminBearer,
}: {
  target: AgentSource | null;
  name: string;
  active: boolean;
  sessionId: string;
  tenantId: string;
  adminBearer?: string;
}) {
  const [loaded, setLoaded] = useState<StarterDetail | null>(null);
  const shared = useRef<{ id: string; read: Promise<AgentSource | null> } | null>(null);
  const id = active ? target?.id : undefined;

  useEffect(() => {
    if (!id) return;
    const pending = shared.current?.id === id ? shared.current.read : null;
    shared.current = null;
    // A version's content does not change; only a failed read is tried again.
    if (!pending && loaded?.id === id && loaded.detail) return;
    let cancelled = false;
    void loadStarterDetail(id, () => pending ?? getSource({ tenantId, adminBearer, sourceId: id })).then((next) => {
      if (!cancelled) setLoaded(next);
    });
    return () => {
      cancelled = true;
    };
  }, [id, sessionId, tenantId, adminBearer]);

  return {
    share: (sourceId: string, read: Promise<AgentSource | null>) => {
      shared.current = { id: sourceId, read };
    },
    starter: !active ? null : target ? starterFor(target, loaded) : defaultStarter(name, ''),
  };
}

function StarterBody({ starter, onPick }: { starter: ChatStarter; onPick?: (question: string) => void }) {
  const chip = 'block w-full whitespace-pre-wrap break-words rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 py-2 text-left text-[var(--aura-chat-ink)]';
  return (
    <>
      <p className="max-w-full whitespace-pre-wrap break-words leading-relaxed text-[var(--aura-chat-ink)]">{starter.intro}</p>
      <ul aria-label="추천 질문" className="flex w-full max-w-xl flex-col gap-2">
        {starter.questions.map((q, i) => (
          <li key={i}>
            {onPick ? (
              <button
                type="button"
                className={`${chip} transition-colors hover:border-[var(--aura-chat-accent)] hover:bg-[#EEF1FE] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--aura-chat-accent)]`}
                onClick={() => onPick(q)}
              >
                {q}
              </button>
            ) : (
              <span className={chip}>{q}</span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** `onPick` only fills the composer: an unregistered tool would run without approval. */
export function ChatStarterView({ starter, onPick }: { starter: ChatStarter | null; onPick: (question: string) => void }) {
  return (
    <section aria-label="대화 시작 안내" aria-busy={!starter} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-6 text-center text-sm">
      <div className="m-auto flex w-full max-w-xl flex-col items-center gap-4">
        <img src={commentsUrl} alt="" className="size-14 shrink-0 opacity-80" />
        {starter ? <StarterBody starter={starter} onPick={onPick} /> : null}
      </div>
    </section>
  );
}

const field =
  'w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)] disabled:bg-[#EEEFF2] disabled:text-[var(--aura-chat-muted)]';

export function ChatStarterEditor({
  name,
  goal,
  baseGoal,
  value,
  disabled = false,
  badge,
  onChange,
}: {
  name: string;
  goal: string;
  /** Goal the owner's text was written for. */
  baseGoal: string;
  value: ChatStarter;
  disabled?: boolean;
  badge?: ReactNode;
  onChange: (next: ChatStarter) => void;
}) {
  const defaults = defaultStarter(name, goal);
  const rows = [...value.questions];
  if (!disabled && rows.length < QUESTIONS_MAX && (!rows.length || rows[rows.length - 1].trim())) rows.push('');
  const setRow = (i: number, text: string) => onChange({ ...value, questions: rows.map((q, j) => (j === i ? text : q)) });
  return (
    <section aria-label="시작 화면 설정" className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
      <h3 className="mb-1 flex items-center text-sm font-semibold text-[var(--aura-chat-ink)]">
        시작 화면
        {badge}
      </h3>
      <p className="mb-3 text-xs text-[var(--aura-chat-muted)]">
        새 대화를 열 때 보여 주는 안내예요. 비워 두면 이름과 목표로 만든 기본 문구를 써요.
      </p>
      {!disabled && isStarterStale(value, baseGoal, goal) ? (
        <div role="status" className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#FEF9C3] px-3 py-2 text-xs text-[#854D0E]">
          <span>목표가 바뀌었어요. 직접 쓴 문구는 그대로 남으니 확인해 주세요.</span>
          <Button type="button" size="sm" variant="outline" onClick={() => onChange(EMPTY_STARTER)}>
            기본값으로 되돌리기
          </Button>
        </div>
      ) : null}
      <label className="mb-1.5 flex justify-between text-xs text-[var(--aura-chat-muted)]" htmlFor="starter-intro">
        <span>시작 문구 (선택)</span>
        <span>{value.intro.length}/{INTRO_MAX}</span>
      </label>
      <textarea
        id="starter-intro"
        aria-label="시작 문구"
        className={`${field} min-h-[88px] py-2`}
        maxLength={INTRO_MAX}
        placeholder={defaults.intro}
        disabled={disabled}
        value={value.intro}
        onChange={(e) => onChange({ ...value, intro: e.target.value })}
      />
      <p className="mb-1.5 mt-3 text-xs text-[var(--aura-chat-muted)]">
        추천 질문 (선택 · 최대 {QUESTIONS_MAX}개, 각 {QUESTION_MAX}자)
      </p>
      <div className="flex flex-col gap-2">
        {rows.map((q, i) => (
          <input
            key={i}
            aria-label={`추천 질문 ${i + 1}`}
            className={`${field} h-9`}
            maxLength={QUESTION_MAX}
            placeholder={hasStarter({ intro: '', questions: value.questions }) ? '질문 추가' : defaults.questions[0]}
            disabled={disabled}
            value={q}
            onChange={(e) => setRow(i, e.target.value)}
          />
        ))}
        {disabled && !rows.length ? <p className="text-xs text-[var(--aura-chat-muted)]">기본 질문을 써요.</p> : null}
      </div>
      <div role="group" aria-label="시작 화면 미리보기" className="mt-3 flex flex-col items-center gap-2 rounded-lg border border-[#D9E0FD] bg-[#EEF1FE] p-3 text-center text-xs">
        <p className="self-start font-semibold text-[var(--aura-chat-accent)]">미리보기</p>
        <StarterBody starter={chatStarter(name, goal, value)} />
      </div>
    </section>
  );
}
