import { useEffect, useMemo, useState } from 'react';
import { Globe, Users, X } from 'lucide-react';
import commentsUrl from '@/assets/icons/agent/chat/comments.svg';
import { Composer } from '@/components/Composer';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { Button } from '@/components/ui/button';
import { createAgUiClient } from '@/lib/ag-ui-client';
import { toastMessageForApiError } from '@/lib/api-error';
import { createAgentFormFingerprint } from '@/lib/create-agent-form';
import { newId } from '@/lib/id';
import { formatChatError } from '@/lib/settings';
import {
  activateSource,
  createCreateAgentSource,
  isPersonalMcpTool,
  listActiveMcpSources,
  mcpToolDescription,
  publishSource,
  type AgentSource,
} from '@/lib/sources';
import { cn } from '@/lib/utils';

export type CreateAgentModalProps = {
  open: boolean;
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  onClose: () => void;
  onPublished: (agent: { name: string; version: string; id: string }) => void;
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

function ToolSelectCard({
  tool,
  checked,
  onToggle,
}: {
  tool: AgentSource;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={cn(
        'flex cursor-pointer items-start gap-3 rounded-lg border bg-white px-3 py-3 transition',
        checked
          ? 'border-[var(--aura-chat-accent)] shadow-[var(--shadow-2)]'
          : 'border-[var(--aura-chat-border)] hover:border-[var(--aura-chat-border-strong)]',
      )}
    >
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-[var(--aura-chat-accent)]"
        checked={checked}
        onChange={onToggle}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-[var(--aura-chat-ink)]">
          {tool.name}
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
  onClose,
  onPublished,
}: CreateAgentModalProps) {
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [instructions, setInstructions] = useState('');
  const [temperature, setTemperature] = useState(1);
  const [visibility, setVisibility] = useState<'private' | 'group' | 'tenant'>(
    'private',
  );
  const [tools, setTools] = useState<string[]>([]);
  const [mcpOptions, setMcpOptions] = useState<AgentSource[]>([]);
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

  const client = useMemo(
    () =>
      createAgUiClient({
        gatewayBase: '/agent',
        headers: { tenantId, principalId },
      }),
    [tenantId, principalId],
  );

  const formFp = createAgentFormFingerprint({
    goal,
    instructions,
    temperature,
    tools,
    visibility,
  });
  const dirty = appliedFp == null || formFp !== appliedFp;

  const canApply =
    Boolean(name.trim()) &&
    Boolean(goal.trim()) &&
    Boolean(instructions.trim()) &&
    !saving &&
    dirty;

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
      if (e.key === 'Escape' && !busy && !saving) onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, busy, saving, onClose]);

  if (!open) return null;

  async function ensureEphemeralActive(): Promise<{
    name: string;
    version: string;
    id: string;
    sessionId: string;
  } | null> {
    if (sourceId && agentName && agentVersion && !dirty) {
      return {
        name: agentName,
        version: agentVersion,
        id: sourceId,
        sessionId,
      };
    }
    const n = name.trim() || `agent-${newId().slice(0, 8)}`;
    const v = `0.0.1-${Date.now().toString(36)}`;
    const created = await createCreateAgentSource({
      tenantId,
      adminBearer,
      body: {
        name: n,
        version: v,
        goal: goal.trim() || undefined,
        systemPrompt: instructions.trim() || undefined,
        temperature,
        tools: mcpOptions
          .filter((m) => tools.includes(m.name))
          .map((m) => ({ server: m.name, version: m.version })),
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
    const userMsg: ChatMessage = {
      id: newId(),
      role: 'user',
      content: [{ type: 'text', text }],
    };
    const asstId = newId();
    setMessages((m) => [
      ...m,
      userMsg,
      { id: asstId, role: 'assistant', content: [] },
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
      onPublished(agent);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  function toggleTool(t: string) {
    setTools((prev) =>
      prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t],
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy && !saving) onClose();
      }}
    >
      <div
        className={cn(
          'flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--aura-chat-border)] bg-white shadow-[var(--shadow-16)]',
        )}
        role="dialog"
        aria-label="에이전트 만들기"
        aria-modal="true"
      >
        <header className="flex items-center justify-between border-b border-[var(--aura-chat-border)] px-4 py-3">
          <h2 className="text-lg font-semibold text-[var(--aura-chat-ink)]">
            에이전트 만들기
          </h2>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={saving || (!canApply && !sourceId)}
              onClick={() => void onPublish()}
            >
              에이전트 배포
            </Button>
            <button
              type="button"
              className="rounded-md p-1.5 text-[var(--aura-chat-muted)] hover:bg-[#F0F0F0] hover:text-[var(--aura-chat-ink)]"
              aria-label="닫기"
              disabled={busy || saving}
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
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <label className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                에이전트 이름
                <RequiredBadge />
              </label>
              <input
                className="h-10 w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)]"
                placeholder="새 에이전트"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={Boolean(sourceId)}
              />
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <label className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                목표
                <RequiredBadge />
              </label>
              <textarea
                className="min-h-[88px] w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)]"
                placeholder="이 에이전트의 목표를 상세히 설명해주세요."
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
              />
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <label className="mb-2 flex items-center text-sm font-medium text-[var(--aura-chat-ink)]">
                지시사항
                <RequiredBadge />
              </label>
              <textarea
                className="min-h-[120px] w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-3 py-2 text-sm outline-none focus:ring-2 focus:ring-[var(--aura-chat-accent)]"
                placeholder="에이전트가 따라야 할 지시사항을 입력하세요."
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
              />
            </section>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <p className="mb-2 text-sm font-medium text-[var(--aura-chat-ink)]">
                창의성
              </p>
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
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
            <label className="block text-xs text-[var(--aura-chat-muted)]">
              공개 범위
              <select
                className="mt-1 h-9 w-full rounded-lg border border-[var(--aura-chat-border-strong)] bg-white px-2 text-sm"
                value={visibility}
                onChange={(e) =>
                  setVisibility(e.target.value as typeof visibility)
                }
              >
                <option value="private">나만</option>
                <option value="group">그룹 공개</option>
                <option value="tenant">전체(테넌트)</option>
              </select>
            </label>
            <section className="rounded-xl border border-[var(--aura-chat-border)] bg-[var(--aura-chat-bg)] p-4">
              <div className="mb-3 flex items-center">
                <h3 className="text-sm font-semibold text-[var(--aura-chat-ink)]">
                  도구 선택
                </h3>
                <ChangeableBadge />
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
                          <ToolSelectCard
                            key={t.id}
                            tool={t}
                            checked={tools.includes(t.name)}
                            onToggle={() => toggleTool(t.name)}
                          />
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
                          <ToolSelectCard
                            key={t.id}
                            tool={t}
                            checked={tools.includes(t.name)}
                            onToggle={() => toggleTool(t.name)}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
              <p className="mt-3 text-[11px] text-[var(--aura-chat-muted)]">
                API 키·연결 테스트는 Admin → Secrets에서 설정합니다.
              </p>
            </section>
            <div className="mt-auto flex justify-between gap-2 pt-2">
              <Button type="button" variant="outline" onClick={onClose}>
                닫기
              </Button>
              <Button
                type="button"
                disabled={!canApply}
                onClick={() => void onApply()}
              >
                입력정보 적용 &gt;&gt;
              </Button>
            </div>
          </form>
          <div className="flex min-h-[320px] flex-col bg-[var(--aura-chat-bg)] p-4">
            <div className="mb-2">
              <p className="text-sm font-medium text-[var(--aura-chat-ink)]">
                에이전트 테스트
                {agentName ? ` · ${agentName}@${agentVersion}` : ''}
              </p>
              <p className="mt-1 text-xs text-[var(--aura-chat-accent)]">
                ※ 입력 정보 변경 시 &apos;입력 정보 적용&apos; 버튼을 반드시
                눌러야 테스트에 반영됩니다.
              </p>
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
                  onHitlResume={(id, _d, payload) => {
                    if (!activeRunId) return;
                    void client.hitlResume(activeRunId, id, payload);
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
          </div>
        </div>
      </div>
    </div>
  );
}
