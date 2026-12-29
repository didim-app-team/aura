import { useEffect, useMemo, useState } from 'react';
import { Globe, Lock, Pencil, Star, Users, X } from 'lucide-react';
import commentsUrl from '@/assets/icons/agent/chat/comments.svg';
import { AgentEditConfirm, AgentEditStatus, AgentHistory, useAgentEdit } from '@/components/AgentEditPanel';
import { AgentIconPicker } from '@/components/AgentIconPicker';
import { Composer } from '@/components/Composer';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { McpInputsPanel } from '@/components/McpInputsPanel';
import { ToolApprovalPanel } from '@/components/ToolApprovalPanel';
import { Button } from '@/components/ui/button';
import { createAgUiClient } from '@/lib/ag-ui-client';
import { buildInvokeMessages } from '@/lib/conversation-history';
import { toastMessageForApiError } from '@/lib/api-error';
import { visibilityPreview } from '@/lib/acl-filters';
import {
  createAgentFormFingerprint,
  buildToolRefs,
  formFromAgentConfig,
  isMcpToolSelected,
  mcpToolKey,
  toggleMcpToolKey,
} from '@/lib/create-agent-form';
import { agentIcon, agentIconUrl, type AgentIcon } from '@/lib/agent-icon';
import { agentDisplayName, agentSlug } from '@/lib/agent-name';
import { canReplaceAgentIcon } from '@/lib/agent-version';
import { newId } from '@/lib/id';
import { formatChatError } from '@/lib/settings';
import {
  activateSource,
  createCreateAgentSource,
  getSource,
  isPersonalMcpTool,
  listActiveMcpSources,
  mcpToolDescription,
  publishSource,
  type AgentSource,
} from '@/lib/sources';
import { cn } from '@/lib/utils';

type OwnerVisibility = 'private' | 'group' | 'tenant';

export type CreateAgentModalProps = {
  open: boolean;
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  /** Login token for test-chat runs; absent in lab mode. */
  gatewayToken?: string;
  onClose: () => void;
  onPublished?: (agent: { name: string; version: string; id: string }) => void;
  /**
   * Edit mode: an existing published agent. The owner edits name, goal, instructions and icon
   * into a new version; creativity and tools stay read-only.
   */
  agent?: AgentSource;
  favorite?: boolean;
  onToggleFavorite?: () => void;
  /** Owner visibility change — resolves true when saved. */
  onSaveVisibility?: (
    agent: AgentSource,
    visibility: OwnerVisibility,
  ) => Promise<boolean>;
  /** Owner icon change (a new version) — resolves null when saved, else the message to show. */
  onSaveIcon?: (agent: AgentSource, icon: AgentIcon) => Promise<string | null>;
  /** After a redeploy or restore; `next` null = this version is stale. */
  onReplaced?: (prev: AgentSource, next: AgentSource | null) => Promise<void>;
  /** Owner retire — resolves null when deleted, else the message to show. */
  onDelete?: (agent: AgentSource) => Promise<string | null>;
};

function RequiredBadge() {
  return (
    <span className="ml-2 rounded bg-[#FEE2E2] px-1.5 py-0.5 text-[10px] font-medium text-[var(--aura-chat-danger)]">
      필수항목
    </span>
  );
}

function ChangeableBadge() {
  return (
    <span className="ml-2 rounded bg-[#DCFCE7] px-1.5 py-0.5 text-[10px] font-medium text-[var(--aura-chat-success)]">
      변경가능
    </span>
  );
}

function LockedBadge() {
  return (
    <span className="ml-2 rounded bg-[#FEE2E2] px-1.5 py-0.5 text-[10px] font-medium text-[var(--aura-chat-danger)]">
      변경불가
    </span>
  );
}

function AgentAvatar({ icon, size = 'md' }: { icon: AgentIcon; size?: 'sm' | 'md' }) {
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full border border-[var(--aura-chat-border)] bg-white',
        size === 'sm' ? 'size-8' : 'size-10',
      )}
      aria-hidden
    >
      <img src={agentIconUrl(icon)} data-agent-icon={icon} alt="" className={size === 'sm' ? 'size-5' : 'size-6'} />
    </span>
  );
}

const VISIBILITY_OPTIONS: { value: OwnerVisibility; label: string }[] = [
  { value: 'private', label: '나만보기' },
  { value: 'group', label: '그룹 공개' },
  { value: 'tenant', label: '전체(테넌트) 공개' },
];

function ToolSelectCard({
  tool,
  checked,
  disabled = false,
  onToggle,
}: {
  tool: AgentSource;
  checked: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={cn(
        'flex items-start gap-3 rounded-lg border bg-white px-3 py-3 transition',
        disabled ? 'cursor-default opacity-70' : 'cursor-pointer',
        checked
          ? 'border-[var(--aura-chat-accent)] shadow-[var(--shadow-2)]'
          : 'border-[var(--aura-chat-border)] hover:border-[var(--aura-chat-border-strong)]',
      )}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-[var(--aura-chat-accent)]"
        checked={checked}
        disabled={disabled}
        onChange={onToggle}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-[var(--aura-chat-ink)]">
          {tool.name}
          <span className="ml-1.5 text-[11px] font-normal text-[var(--aura-chat-tertiary)]">
            v{tool.version}
          </span>
        </span>
        <span className="mt-0.5 block text-xs leading-snug text-[var(--aura-chat-muted)]">
          {mcpToolDescription(tool)}
        </span>
      </span>
    </label>
  );
}

export function CreateAgentModal({
  open,
  tenantId,
  principalId,
  adminBearer,
  gatewayToken,
  onClose,
  onPublished,
  agent: editAgent,
  favorite = false,
  onToggleFavorite,
  onSaveVisibility,
  onSaveIcon,
  onReplaced,
  onDelete,
}: CreateAgentModalProps) {
  const editing = Boolean(editAgent);
  const isOwner = Boolean(
    editAgent && principalId && editAgent.ownerPrincipalId === principalId,
  );
  const [name, setName] = useState('');
  const [icon, setIcon] = useState<AgentIcon>('default');
  const [savedIcon, setSavedIcon] = useState<AgentIcon>('default');
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [replaceable, setReplaceable] = useState(false);
  const [goal, setGoal] = useState('');
  const [instructions, setInstructions] = useState('');
  const [temperature, setTemperature] = useState(1);
  const [visibility, setVisibility] = useState<OwnerVisibility>('private');
  const [savedVisibility, setSavedVisibility] =
    useState<OwnerVisibility>('private');
  const [confirm, setConfirm] = useState<'deploy' | 'delete' | null>(null);
  const [tools, setTools] = useState<string[]>([]);
  const [mcpOptions, setMcpOptions] = useState<AgentSource[]>([]);
  const [approvals, setApprovals] = useState<Record<string, string[]>>({});
  const [overlayIds, setOverlayIds] = useState<Record<string, string>>({});
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState('');
  const [agentVersion, setAgentVersion] = useState('');
  const [appliedFp, setAppliedFp] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [abort, setAbort] = useState<AbortController | null>(null);
  const [sessionId, setSessionId] = useState(() => `sess-${newId()}`);
  const [saving, setSaving] = useState(false);
  const [historyTab, setHistoryTab] = useState(false);
  const [visibilityTouched, setVisibilityTouched] = useState(false);
  const edit = useAgentEdit({
    open,
    agent: editAgent,
    tenantId,
    principalId,
    adminBearer,
    shared: visibilityTouched || visibility !== savedVisibility ? visibility !== 'private' : undefined,
    beforeDeploy: saveVisibility,
    onReplaced,
  });
  const editBusy = edit.busy || edit.confirm != null;

  const client = useMemo(
    () =>
      createAgUiClient({
        gatewayBase: '/agent',
        headers: { tenantId, principalId, token: gatewayToken },
      }),
    [tenantId, principalId, gatewayToken],
  );

  const formFp = createAgentFormFingerprint({
    goal,
    instructions,
    temperature,
    tools,
    visibility,
    icon,
    overlays: overlayIds,
    approvals,
  });
  const dirty = appliedFp == null || formFp !== appliedFp;

  const canApply =
    Boolean(name.trim()) &&
    Boolean(goal.trim()) &&
    Boolean(instructions.trim()) &&
    !saving &&
    dirty;

  // Fresh form per open; edit mode prefills from the stored config.
  useEffect(() => {
    if (!open) return;
    setMessages([]);
    setInput('');
    setError(null);
    setConfirm(null);
    setSessionId(`sess-${newId()}`);
    setSourceId(null);
    setAgentName('');
    setAgentVersion('');
    setAppliedFp(null);
    setOverlayIds({});
    setIconPickerOpen(false);
    setReplaceable(false);
    setHistoryTab(false);
    setVisibilityTouched(false);
    if (!editAgent) {
      setName('');
      setIcon('default');
      setGoal('');
      setInstructions('');
      setTemperature(1);
      setTools([]);
      setApprovals({});
      setVisibility('private');
      setSavedVisibility('private');
      return;
    }
    const apply = (cfg: Record<string, unknown> | undefined) => {
      const f = formFromAgentConfig({
        ...cfg,
        visibility: editAgent.visibility ?? cfg?.visibility,
      });
      setName(agentDisplayName({ ...editAgent, config: cfg ?? editAgent.config }));
      setGoal(f.goal || editAgent.goal || '');
      setInstructions(f.instructions);
      setTemperature(f.temperature);
      setTools(f.tools);
      setApprovals(f.approvals ?? {});
      setVisibility(f.visibility);
      setSavedVisibility(f.visibility);
      const stored = agentIcon({ icon: editAgent.icon, config: cfg });
      setIcon(stored);
      setSavedIcon(stored);
    };
    apply(editAgent.config);
    let cancelled = false;
    void getSource({ tenantId, adminBearer, sourceId: editAgent.id }).then(
      (full) => {
        if (!cancelled && full?.config) {
          apply(full.config);
          setReplaceable(canReplaceAgentIcon(full));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [open, editAgent?.id]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    listActiveMcpSources({ tenantId, adminBearer })
      .then((rows) => {
        if (cancelled) return;
        setMcpOptions(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        setMcpOptions([]);
        setError(toastMessageForApiError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, tenantId, adminBearer]);

  const publicTools = useMemo(
    () => mcpOptions.filter((t) => !isPersonalMcpTool(t)),
    [mcpOptions],
  );
  const personalTools = useMemo(
    () => mcpOptions.filter((t) => isPersonalMcpTool(t)),
    [mcpOptions],
  );

  useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !busy && !saving && !confirm && !editBusy) onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, busy, saving, confirm, editBusy, onClose]);

  if (!open) return null;

  async function ensureEphemeralActive(): Promise<{
    name: string;
    version: string;
    id: string;
    sessionId: string;
  } | null> {
    if (editAgent) {
      return {
        name: editAgent.name,
        version: editAgent.version,
        id: editAgent.id,
        sessionId,
      };
    }
    if (sourceId && agentName && agentVersion && !dirty) {
      return {
        name: agentName,
        version: agentVersion,
        id: sourceId,
        sessionId,
      };
    }
    // Lineage key stays fixed for this draft; the typed name is display-only (bundle-identity.md §2.1).
    const n = agentName || agentSlug(name);
    const v = `0.0.1-${Date.now().toString(36)}`;
    const created = await createCreateAgentSource({
      tenantId,
      adminBearer,
      body: {
        name: n,
        displayName: name.trim() || undefined,
        icon,
        version: v,
        goal: goal.trim() || undefined,
        systemPrompt: instructions.trim() || undefined,
        temperature,
        tools: buildToolRefs(mcpOptions, tools, overlayIds, approvals),
        visibility,
        ephemeral: true,
      },
    });
    if (!created.ok) {
      setError(created.error);
      return null;
    }
    const act = await activateSource({
      tenantId,
      adminBearer,
      sourceId: created.source.id,
    });
    if (!act.ok) {
      setError(act.error || 'activate_failed');
      return null;
    }
    const sid = `sess-${newId()}`;
    setSourceId(created.source.id);
    setAgentName(created.source.name);
    setAgentVersion(created.source.version);
    setAppliedFp(formFp);
    setSessionId(sid);
    return {
      name: created.source.name,
      version: created.source.version,
      id: created.source.id,
      sessionId: sid,
    };
  }

  async function onApply() {
    setSaving(true);
    setError(null);
    try {
      await ensureEphemeralActive();
    } finally {
      setSaving(false);
    }
  }

  async function onSend() {
    const text = input.trim();
    if (!text || busy) return;
    setError(null);
    setInput('');
    const agent = await ensureEphemeralActive();
    if (!agent) return;
    // Prior turns of this test thread → AG-UI messages (LLM history), same as the main chat.
    // Without them the agent only sees recalled notes and loses "that file" from the last answer.
    const invokeMessages = buildInvokeMessages(messages, text);
    const userMsg: ChatMessage = {
      id: newId(),
      role: 'user',
      content: [{ type: 'text', text }],
    };
    const asstId = newId();
    setMessages((m) => [
      ...m,
      userMsg,
      { id: asstId, role: 'assistant', content: [], createdAt: Date.now() },
    ]);
    setBusy(true);
    const ac = new AbortController();
    setAbort(ac);
    try {
      for await (const y of client.run(
        {
          agent: agent.name,
          version: agent.version,
          text,
          sessionId: agent.sessionId,
          messages: invokeMessages,
        },
        ac.signal,
      )) {
        setActiveRunId(y.runId);
        setMessages((m) =>
          m.map((row) =>
            row.id === asstId ? { ...row, content: y.content } : row,
          ),
        );
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(formatChatError(err));
      }
    } finally {
      setBusy(false);
      setAbort(null);
    }
  }

  async function onPublish() {
    setSaving(true);
    setError(null);
    try {
      const agent = await ensureEphemeralActive();
      if (!agent) return;
      const pub = await publishSource({
        tenantId,
        adminBearer,
        sourceId: agent.id,
      });
      if (!pub.ok) {
        setError(pub.error || 'publish_failed');
        return;
      }
      setConfirm(null);
      onPublished?.(agent);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  async function saveVisibility(): Promise<boolean> {
    if (!editAgent || visibility === savedVisibility || !onSaveVisibility) return true;
    const ok = await onSaveVisibility(editAgent, visibility);
    if (!ok) {
      setError('공개 범위를 변경하지 못했습니다.');
      return false;
    }
    setSavedVisibility(visibility);
    setVisibilityTouched(true);
    return true;
  }

  async function onSaveEdit() {
    if (!editAgent) return;
    setSaving(true);
    setError(null);
    try {
      // Visibility first: the new version inherits it.
      if (!(await saveVisibility())) return;
      if (!revising && icon !== savedIcon && onSaveIcon) {
        const err = await onSaveIcon(editAgent, icon);
        if (err) setError(err);
        else setSavedIcon(icon);
      }
    } finally {
      setSaving(false);
    }
  }

  async function onConfirmDelete() {
    if (!editAgent || !onDelete) return;
    setSaving(true);
    setError(null);
    try {
      const err = await onDelete(editAgent);
      setConfirm(null);
      if (!err) onClose();
      else setError(err);
    } finally {
      setSaving(false);
    }
  }

  const visibilityEditable = !editing || (isOwner && Boolean(onSaveVisibility));
  const definitionLocked = editing;
  const revising = Boolean(edit.versions);
  const textLocked = editing && !revising;
  const iconEditable = !editing || revising || (edit.unavailable && isOwner && Boolean(onSaveIcon) && replaceable);
  const editDirty = editing && (visibility !== savedVisibility || (!revising && icon !== savedIcon));
  const shownIcon = revising ? edit.content.icon : icon;

  function onOverlayId(srcId: string, overlayId: string | null) {
    setOverlayIds((prev) => {
      if ((prev[srcId] ?? null) === overlayId) return prev;
      const next = { ...prev };
      if (overlayId) next[srcId] = overlayId;
      else delete next[srcId];
      return next;
    });
  }

  function toggleTool(t: AgentSource) {
    setTools((prev) => toggleMcpToolKey(prev, t));
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy && !saving && !edit.busy) onClose();
      }}
    >
      <div
        className={cn(
          'flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--aura-chat-border)] bg-white shadow-[var(--shadow-16)]',
        )}
        role="dialog"
        aria-label={editing ? `${agentDisplayName(editAgent!)} 설정` : '에이전트 만들기'}
        aria-modal="true"
      >
        <header className="flex items-center justify-between border-b border-[var(--aura-chat-border)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {editing ? <AgentAvatar icon={shownIcon} size="sm" /> : null}
            <h2 className="truncate text-lg font-semibold text-[var(--aura-chat-ink)]">
              {editing ? editAgent!.name : '에이전트 만들기'}
            </h2>
            {editing && onToggleFavorite ? (
              <button
                type="button"
                className="rounded p-1 hover:bg-[#F0F0F0]"
                aria-label={favorite ? '즐겨찾기 해제' : '즐겨찾기 추가'}
                aria-pressed={favorite}
                onClick={onToggleFavorite}
              >
                <Star
                  className={cn(
                    'size-4',
                    favorite
                      ? 'fill-[var(--aura-chat-accent)] text-[var(--aura-chat-accent)]'
                      : 'text-[var(--aura-chat-tertiary)]',
                  )}
                />
              </button>
            ) : null}
          </div>
          <div className="flex items-center gap-2">
            {editing ? (
              <>
                {isOwner && onDelete ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={saving || edit.busy}
                    onClick={() => setConfirm('delete')}
                  >
                    삭제
                  </Button>
                ) : null}
                {visibilityEditable || iconEditable ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={saving || edit.busy || !editDirty}
                    onClick={() => void onSaveEdit()}
                  >
                    {revising ? '공개범위 저장' : '변경 저장'}
                  </Button>
                ) : null}
              </>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={saving || (!canApply && !sourceId)}
                onClick={() => setConfirm('deploy')}
              >
                에이전트 배포
              </Button>
            )}
            <button
              type="button"
              className="rounded-md p-1.5 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0] hover:text-[var(--aura-chat-ink)]"
              aria-label="닫기"
              disabled={busy || saving || edit.busy}
              onClick={onClose}
            >
              <X className="size-4" />
            </button>
          </div>
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-2">
          <form
            className="flex flex-col gap-4 overflow-y-auto border-b border-[var(--aura-chat-border)] p-4 md:border-b-0 md:border-r"
            onSubmit={(e) => e.preventDefault()}
          >
            <AgentEditStatus edit={edit} disabled={saving || busy} />
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <label className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                에이전트 이름
                {textLocked ? <LockedBadge /> : <RequiredBadge />}
              </label>
              <div className="flex items-center gap-3">
                {iconEditable ? (
                  <button
                    type="button"
                    className="relative shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--aura-chat-accent)]"
                    aria-label="아이콘 선택"
                    aria-haspopup="dialog"
                    title="아이콘 선택"
                    disabled={saving}
                    onClick={() => setIconPickerOpen(true)}
                  >
                    <AgentAvatar icon={shownIcon} />
                    <span className="absolute -bottom-0.5 -right-0.5 flex size-4 items-center justify-center rounded-full bg-[var(--aura-chat-accent)] text-white">
                      <Pencil className="size-2.5" aria-hidden />
                    </span>
                  </button>
                ) : (
                  <AgentAvatar icon={shownIcon} />
                )}
                <input
                  className="h-10 min-w-0 flex-1 rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)] disabled:bg-[#EEEFF2] disabled:text-[var(--aura-chat-muted)]"
                  placeholder="새 에이전트"
                  aria-label="에이전트 이름"
                  value={revising ? edit.content.displayName : name}
                  onChange={(e) => (revising ? edit.update({ displayName: e.target.value }) : setName(e.target.value))}
                  disabled={textLocked || Boolean(sourceId)}
                />
              </div>
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <label className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                목표
                {textLocked ? <LockedBadge /> : <RequiredBadge />}
              </label>
              <textarea
                className="min-h-[88px] w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)] disabled:bg-[#EEEFF2] disabled:text-[var(--aura-chat-muted)]"
                placeholder="이 에이전트의 목표를 상세히 설명해주세요."
                aria-label="목표"
                disabled={textLocked}
                value={revising ? edit.content.goal : goal}
                onChange={(e) => (revising ? edit.update({ goal: e.target.value }) : setGoal(e.target.value))}
              />
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <label className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                지시사항
                {textLocked ? <LockedBadge /> : <RequiredBadge />}
              </label>
              <textarea
                className="min-h-[120px] w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)] disabled:bg-[#EEEFF2] disabled:text-[var(--aura-chat-muted)]"
                placeholder="에이전트가 따라야 할 지시사항을 입력하세요."
                aria-label="지시사항"
                disabled={textLocked}
                value={revising ? edit.content.instructions : instructions}
                onChange={(e) => (revising ? edit.update({ instructions: e.target.value }) : setInstructions(e.target.value))}
              />
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <p className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                창의성
                {definitionLocked ? <LockedBadge /> : null}
              </p>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                disabled={definitionLocked}
                className="w-full accent-[var(--aura-chat-accent)]"
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
              />
              <div className="mt-2 flex justify-between text-[10px] text-[var(--aura-chat-muted)]">
                <span>0 보수적</span>
                <span>1 균형</span>
                <span>2 창의적</span>
              </div>
              <p className="mt-1 text-center text-lg font-semibold text-[var(--aura-chat-ink)]">
                {temperature.toFixed(1)}
              </p>
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <div className="mb-3 flex items-center">
                <h3 className="text-sm font-semibold text-[var(--aura-chat-ink)]">
                  공유 및 권한
                </h3>
                {visibilityEditable ? <ChangeableBadge /> : <LockedBadge />}
              </div>
              <label
                htmlFor="agent-visibility"
                className="mb-1.5 block text-xs text-[var(--aura-chat-muted)]"
              >
                접근 권한 설정 (필수값)
              </label>
              <div className="relative">
                <Lock
                  className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-[var(--aura-chat-muted)]"
                  aria-hidden
                />
                <select
                  id="agent-visibility"
                  className="h-10 w-full appearance-none rounded-lg border border-[var(--aura-chat-border-strong)] bg-white pl-9 pr-8 text-sm disabled:bg-[#EEEFF2] disabled:text-[var(--aura-chat-muted)]"
                  value={visibility}
                  disabled={!visibilityEditable}
                  onChange={(e) =>
                    setVisibility(e.target.value as OwnerVisibility)
                  }
                >
                  {VISIBILITY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <span
                  className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-[var(--aura-chat-muted)]"
                  aria-hidden
                >
                  ▾
                </span>
              </div>
              <div className="mt-3 rounded-lg border border-[#D9E0FD] bg-[#EEF1FE] px-3 py-2">
                <p className="text-xs font-semibold text-[var(--aura-chat-accent)]">
                  권한 미리보기
                </p>
                <p className="mt-0.5 text-xs text-[var(--aura-chat-accent)]">
                  {visibilityPreview(visibility)}
                </p>
              </div>
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <div className="mb-3 flex items-center">
                <h3 className="text-sm font-semibold text-[var(--aura-chat-ink)]">
                  도구 선택
                </h3>
                {definitionLocked ? <LockedBadge /> : <ChangeableBadge />}
              </div>
              {mcpOptions.length === 0 ? (
                <p className="text-xs text-[var(--aura-chat-muted)]">
                  표시할 MCP가 없습니다. Admin에서 MCP grant(테넌트/플랫폼
                  global 포함)를 등록하세요.
                </p>
              ) : (
                <div className="flex flex-col gap-4">
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--aura-chat-ink)]">
                      <Globe
                        className="size-3.5 shrink-0 text-[var(--aura-chat-accent)]"
                        aria-hidden
                      />
                      <span>공용 도구 (관리자가 미리 설정)</span>
                    </div>
                    {publicTools.length === 0 ? (
                      <p className="px-1 text-[11px] text-[var(--aura-chat-tertiary)]">
                        공용 도구 없음
                      </p>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {publicTools.map((t) => (
                          <div key={t.id}>
                            <ToolSelectCard
                              tool={t}
                              checked={isMcpToolSelected(tools, t)}
                              disabled={definitionLocked}
                              onToggle={() => toggleTool(t)}
                            />
                            {isMcpToolSelected(tools, t) ? (
                              <McpInputsPanel
                                tenantId={tenantId}
                                principalId={principalId}
                                adminBearer={adminBearer}
                                server={t.name}
                                sourceId={t.id}
                                onOverlayId={onOverlayId}
                              />
                            ) : null}
                            {isMcpToolSelected(tools, t) ? (
                              <ToolApprovalPanel
                                tenantId={tenantId}
                                principalId={principalId}
                                adminBearer={adminBearer}
                                server={t.name}
                                version={t.version}
                                value={approvals[mcpToolKey(t)] ?? []}
                                disabled={definitionLocked}
                                onChange={(names) =>
                                  setApprovals((prev) => ({ ...prev, [mcpToolKey(t)]: names }))
                                }
                              />
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[var(--aura-chat-ink)]">
                      <Users
                        className="size-3.5 shrink-0 text-[#7C3AED]"
                        aria-hidden
                      />
                      <span>개인 도구 (개별 설정 필요)</span>
                    </div>
                    {personalTools.length === 0 ? (
                      <p className="px-1 text-[11px] text-[var(--aura-chat-tertiary)]">
                        개인 도구 없음
                      </p>
                    ) : (
                      <div className="flex flex-col gap-2">
                        {personalTools.map((t) => (
                          <div key={t.id}>
                            <ToolSelectCard
                              tool={t}
                              checked={isMcpToolSelected(tools, t)}
                              disabled={definitionLocked}
                              onToggle={() => toggleTool(t)}
                            />
                            {isMcpToolSelected(tools, t) ? (
                              <McpInputsPanel
                                tenantId={tenantId}
                                principalId={principalId}
                                adminBearer={adminBearer}
                                server={t.name}
                                sourceId={t.id}
                                onOverlayId={onOverlayId}
                              />
                            ) : null}
                            {isMcpToolSelected(tools, t) ? (
                              <ToolApprovalPanel
                                tenantId={tenantId}
                                principalId={principalId}
                                adminBearer={adminBearer}
                                server={t.name}
                                version={t.version}
                                value={approvals[mcpToolKey(t)] ?? []}
                                disabled={definitionLocked}
                                onChange={(names) =>
                                  setApprovals((prev) => ({ ...prev, [mcpToolKey(t)]: names }))
                                }
                              />
                            ) : null}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
              <p className="mt-3 text-[11px] text-[var(--aura-chat-muted)]">
                도구가 요구하는 API 키는 내 시크릿에서 골라 연결해요(프로필 → 시크릿 관리).
                필수 값이 비어 있어도 배포는 되지만, 실행 시 도구가 오류를 돌려줘요.
              </p>
            </section>
            <div className="mt-auto flex justify-between gap-2 pt-2">
              <Button type="button" variant="outline" onClick={onClose}>
                닫기
              </Button>
              {editing ? null : (
                <Button
                  type="button"
                  disabled={!canApply}
                  onClick={() => void onApply()}
                >
                  입력정보 적용 &gt;&gt;
                </Button>
              )}
            </div>
          </form>
          <div className="flex min-h-[320px] flex-col bg-[var(--aura-chat-bg)] p-4">
            {revising ? (
              <div className="mb-2 flex gap-2" role="tablist">
                {([[false, '테스트'], [true, '변경 이력']] as const).map(([tab, label]) => (
                  <Button
                    key={label}
                    type="button"
                    size="sm"
                    role="tab"
                    aria-selected={historyTab === tab}
                    variant={historyTab === tab ? 'default' : 'outline'}
                    onClick={() => setHistoryTab(tab)}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            ) : null}
            {revising && historyTab ? <AgentHistory edit={edit} disabled={saving || busy} /> : (
            <>
            <div className="mb-2">
              <p className="text-sm font-medium text-[var(--aura-chat-ink)]">
                에이전트 테스트
                {!editing && agentName ? ` · ${agentName}@${agentVersion}` : ''}
              </p>
              {revising && edit.canDeploy ? (
                <p className="mt-1 text-xs text-[var(--aura-chat-accent)]">
                  ※ 테스트는 현재 배포된 버전으로 진행돼요. 수정한 내용은 재배포한 뒤 반영됩니다.
                </p>
              ) : null}
              {editing ? null : (
                <p className="mt-1 text-xs text-[var(--aura-chat-accent)]">
                  ※ 입력 정보 변경 시 &apos;입력 정보 적용&apos; 버튼을 반드시
                  눌러야 테스트에 반영됩니다.
                </p>
              )}
            </div>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--aura-chat-border)] bg-white">
              {messages.length === 0 && !busy ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center text-sm text-[var(--aura-chat-muted)]">
                  <img src={commentsUrl} alt="" className="size-14 opacity-80" />
                  <p>
                    에이전트에게 메시지를 보내 어떻게 응답하는지 테스트
                    해보세요
                  </p>
                </div>
              ) : (
                <MessageThread
                  messages={messages}
                  busy={busy}
                  emptyHint="에이전트에게 메시지를 보내 어떻게 응답하는지 테스트 해보세요"
                  onHitlResume={async (id, payload) => {
                    if (!activeRunId) throw new Error('run_id_missing');
                    await client.hitlResume(activeRunId, id, payload);
                  }}
                />
              )}
              {error ? (
                <p className="px-4 pb-2 text-sm text-[var(--aura-chat-danger)]" role="alert">
                  {error}
                </p>
              ) : null}
              <div className="border-t border-[var(--aura-chat-border)] p-3">
                <Composer
                  value={input}
                  busy={busy}
                  compact
                  onChange={setInput}
                  onSend={() => void onSend()}
                  onStop={() => {
                    if (activeRunId) void client.cancel(activeRunId);
                    abort?.abort();
                  }}
                />
              </div>
            </div>
            </>
            )}
          </div>
        </div>
      </div>
      {iconPickerOpen ? (
        <AgentIconPicker
          value={shownIcon}
          onSelect={(next) => {
            if (revising) edit.update({ icon: next });
            else setIcon(next);
            setIconPickerOpen(false);
          }}
          onClose={() => setIconPickerOpen(false)}
        />
      ) : null}
      <AgentEditConfirm edit={edit} />
      <ConfirmDialog
        open={confirm === 'deploy'}
        title="에이전트 배포"
        message="적용된 내용으로 에이전트를 배포하시겠습니까?"
        busy={saving}
        onConfirm={() => void onPublish()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        title="에이전트 삭제"
        message={`「${editAgent?.name ?? ''}」을(를) 삭제하시겠습니까? 삭제한 에이전트는 갤러리에서 사라집니다.`}
        confirmLabel="삭제"
        destructive
        busy={saving}
        onConfirm={() => void onConfirmDelete()}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
