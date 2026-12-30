import { useEffect, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import {
  changeAgent,
  changeSummary,
  editErrorMessage,
  impactNotice,
  isAgentContentValid,
  isStaleEditError,
  loadAgentVersions,
  lockedReason,
  revisionLabel,
  sameAgentContent,
  type AgentChange,
  type AgentContent,
  type AgentRevision,
  type AgentVersions,
} from '@/lib/agent-edit';
import { agentIconUrl } from '@/lib/agent-icon';
import type { AgentSource } from '@/lib/sources';
import { formatMessageTime } from '@/lib/time-format';

type Message = { text: string; error?: boolean };
type Confirm = { kind: 'deploy' } | { kind: 'discard' } | { kind: 'restore'; target: AgentRevision };

const when = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? formatMessageTime(t) : '';
};

/** State of editing one published agent inside the settings modal. */
export function useAgentEdit({
  open,
  agent,
  tenantId,
  principalId,
  adminBearer,
  shared,
  beforeDeploy,
  onReplaced,
}: {
  open: boolean;
  agent?: AgentSource;
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  /** Visibility chosen in the form; undefined = what the server said. */
  shared?: boolean;
  /** Runs before a replacement; false stops it. */
  beforeDeploy: () => Promise<boolean>;
  /** `next` null = the base was stale, reload the latest. */
  onReplaced?: (prev: AgentSource, next: AgentSource | null) => Promise<void>;
}) {
  const [versions, setVersions] = useState<AgentVersions | null | undefined>(undefined);
  const [content, setContent] = useState<AgentContent>({ displayName: '', goal: '', instructions: '', icon: 'default' });
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const carry = useRef<(Message & { name: string }) | null>(null);
  const auth = { tenantId, principalId, adminBearer };
  const enabled = Boolean(open && agent && onReplaced);

  function show(v: AgentVersions | null) {
    setVersions(v);
    if (v?.editable && v.history[0]) setContent(v.draft ?? v.history[0]);
  }

  useEffect(() => {
    setVersions(undefined);
    setConfirm(null);
    setMessage(enabled && carry.current?.name === agent?.name ? carry.current : null);
    carry.current = null;
    if (!enabled || !agent) return;
    let cancelled = false;
    void loadAgentVersions({ tenantId, principalId, adminBearer, sourceId: agent.id }).then((v) => {
      if (!cancelled) show(v);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, agent?.id]);

  const editable = enabled && versions?.editable && versions.history[0] ? versions : null;
  const current = editable?.history[0];
  const valid = isAgentContentValid(content);

  async function run(change: AgentChange, done: string) {
    if (!agent || !onReplaced) return;
    setBusy(true);
    setMessage(null);
    try {
      const replaces = change.action === 'deploy' || change.action === 'restore';
      if (replaces && !(await beforeDeploy())) return;
      const res = await changeAgent({ ...auth, agent, change });
      if (!res.ok) {
        const msg = { text: editErrorMessage(res.error), error: true };
        setMessage(msg);
        if (isStaleEditError(res.error)) {
          carry.current = { ...msg, name: agent.name };
          await onReplaced(agent, null);
        }
        return;
      }
      if (replaces) {
        carry.current = { text: done, name: agent.name };
        await onReplaced(agent, res.agent);
        return;
      }
      show(await loadAgentVersions({ ...auth, sourceId: agent.id }));
      setMessage({ text: done });
    } finally {
      setConfirm(null);
      setBusy(false);
    }
  }

  return {
    enabled,
    loading: enabled && versions === undefined,
    /** The server gave no answer about versions. */
    unavailable: !enabled || versions === null,
    reason: versions && !versions.editable ? versions.reason : '',
    versions: editable,
    current,
    content,
    update: (patch: Partial<AgentContent>) => setContent((c) => ({ ...c, ...patch })),
    valid,
    canSave: Boolean(editable && current && valid && !sameAgentContent(content, editable.draft ?? current)),
    canDeploy: Boolean(current && valid && !sameAgentContent(content, current)),
    notice: impactNotice(shared ?? editable?.shared ?? false),
    confirm,
    setConfirm,
    busy,
    message,
    save: () => run({ action: 'save', content }, '수정본을 저장했어요. 재배포하기 전까지 대화에는 적용되지 않아요.'),
    apply: () => {
      if (!confirm) return;
      if (confirm.kind === 'discard') void run({ action: 'discard' }, '수정본을 버렸어요.');
      else if (confirm.kind === 'deploy') void run({ action: 'deploy', content }, '재배포했어요.');
      else void run({ action: 'restore', restoreFrom: confirm.target.id }, `${revisionLabel(confirm.target)} 설정으로 복원했어요.`);
    },
  };
}

export type AgentEdit = ReturnType<typeof useAgentEdit>;

function ContentView({ c }: { c: AgentContent }) {
  return (
    <dl className="mt-2 space-y-1.5 text-xs text-[var(--aura-chat-ink)]">
      <div className="flex items-center gap-2">
        <img src={agentIconUrl(c.icon)} alt="" className="size-5" />
        <dt className="sr-only">이름</dt>
        <dd className="font-semibold">{c.displayName}</dd>
      </div>
      {[
        ['목표', c.goal],
        ['지시사항', c.instructions],
        ...(c.starter
          ? [['시작 문구', c.starter.intro || '(기본값)'], ['추천 질문', c.starter.questions.join('\n') || '(기본값)']]
          : []),
      ].map(([label, text]) => (
        <div key={label}>
          <dt className="text-[var(--aura-chat-muted)]">{label}</dt>
          <dd className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">{text || '(없음)'}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Deployment status, draft actions and the impact notice above the form. */
export function AgentEditStatus({ edit, disabled }: { edit: AgentEdit; disabled?: boolean }) {
  const { versions, current, message } = edit;
  if (!edit.enabled) return null;
  const note = message ? (
    <p
      role={message.error ? 'alert' : 'status'}
      className={`mt-2 text-xs ${message.error ? 'text-[var(--aura-chat-danger)]' : 'text-[var(--aura-chat-success)]'}`}
    >
      {message.text}
    </p>
  ) : null;
  if (!versions || !current) {
    return (
      <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] px-4 py-3 text-xs text-[var(--aura-chat-muted)]">
        {edit.loading ? '버전 정보를 불러오는 중…' : lockedReason(edit.reason)}
        {note}
      </section>
    );
  }
  const off = edit.busy || disabled;
  return (
    <section aria-label="배포 상태" className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
      <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--aura-chat-ink)]">
        <span className="font-semibold">현재 버전 {revisionLabel(current)}</span>
        <span className="rounded bg-[#DCFCE7] px-1.5 py-0.5 text-[10px] font-medium text-[var(--aura-chat-success)]">배포됨</span>
        <span className="text-xs text-[var(--aura-chat-muted)]">{when(current.deployedAt)}</span>
      </div>
      <p className="mt-1.5 text-xs text-[var(--aura-chat-ink)]">
        {versions.draft
          ? `미배포 수정본 있음 · ${when(versions.draft.expiresAt)}까지 보관돼요.`
          : `미배포 수정본 없음 · 저장한 수정본은 ${versions.draftTtlDays}일 동안 보관돼요.`}
      </p>
      <details className="mt-2 text-xs text-[var(--aura-chat-muted)]">
        <summary className="cursor-pointer">현재 배포된 내용 보기</summary>
        <ContentView c={current} />
      </details>
      <p className="mt-3 rounded-lg border border-[#D9E0FD] bg-[#EEF1FE] px-3 py-2 text-xs text-[var(--aura-chat-accent)]">
        재배포하면 {edit.notice}
      </p>
      {edit.valid ? null : (
        <p className="mt-2 text-xs text-[var(--aura-chat-danger)]">이름, 목표, 지시사항을 모두 입력해 주세요.</p>
      )}
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        {versions.draft ? (
          <Button type="button" size="sm" variant="outline" disabled={off} onClick={() => edit.setConfirm({ kind: 'discard' })}>
            수정본 버리기
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" disabled={off || !edit.canSave} onClick={() => void edit.save()}>
          수정본 저장
        </Button>
        <Button type="button" size="sm" disabled={off || !edit.canDeploy} onClick={() => edit.setConfirm({ kind: 'deploy' })}>
          재배포
        </Button>
      </div>
      {note}
    </section>
  );
}

export function AgentHistory({ edit, disabled }: { edit: AgentEdit; disabled?: boolean }) {
  const history = edit.versions?.history ?? [];
  return (
    <ol className="min-h-0 flex-1 space-y-3 overflow-y-auto">
      {history.map((r) => (
        <li key={r.id} className="rounded-xl border border-[var(--aura-chat-border)] bg-white p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="text-sm text-[var(--aura-chat-ink)]">
              <span className="font-semibold">{revisionLabel(r)}</span>
              {r.current ? <span className="ml-2 text-xs text-[var(--aura-chat-success)]">현재 배포</span> : null}
              <span className="ml-2 text-xs text-[var(--aura-chat-muted)]">{when(r.deployedAt)}</span>
              <p className="mt-0.5 text-xs text-[var(--aura-chat-muted)]">{changeSummary(r, history)}</p>
            </div>
            {r.current ? null : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={`${revisionLabel(r)} 복원`}
                disabled={edit.busy || disabled}
                onClick={() => edit.setConfirm({ kind: 'restore', target: r })}
              >
                복원
              </Button>
            )}
          </div>
          <ContentView c={r} />
        </li>
      ))}
    </ol>
  );
}

export function AgentEditConfirm({ edit }: { edit: AgentEdit }) {
  const c = edit.confirm;
  const lose = edit.versions?.draft || edit.canSave ? ' 배포하지 않은 수정 내용은 사라져요.' : '';
  const text =
    c?.kind === 'discard'
      ? { title: '수정본 버리기', label: '버리기', message: '저장한 수정본을 버리고 현재 배포된 내용으로 돌아갑니다.' }
      : c?.kind === 'restore'
        ? {
            title: `${revisionLabel(c.target)} 복원`,
            label: '복원',
            message: `${revisionLabel(c.target)}의 이름·목표·지시사항·아이콘으로 새 버전을 배포해요. 공개범위와 나머지 설정은 지금 그대로예요.${lose} ${edit.notice}`,
          }
        : { title: '에이전트 재배포', label: '재배포', message: `수정한 내용으로 새 버전을 배포해요. ${edit.notice}` };
  return (
    <ConfirmDialog
      open={c != null}
      title={text.title}
      message={text.message}
      confirmLabel={text.label}
      destructive={c?.kind === 'discard'}
      busy={edit.busy}
      onConfirm={edit.apply}
      onCancel={() => edit.setConfirm(null)}
    />
  );
}
