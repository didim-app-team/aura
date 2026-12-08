import { useMemo, useState } from 'react';
import commentsUrl from '@/assets/icons/agent/chat/comments.svg';
import { Composer } from '@/components/Composer';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { Button } from '@/components/ui/button';
import { createAgUiClient } from '@/lib/ag-ui-client';
import { newId } from '@/lib/id';
import { formatChatError } from '@/lib/settings';
import {
  activateSource,
  createCreateAgentSource,
  publishSource,
} from '@/lib/sources';
import { cn } from '@/lib/utils';

const TOOL_OPTIONS = ['mcp_tool', 'web_search', 'calendar', 'rag'] as const;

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
  const [visibility, setVisibility] = useState<'public' | 'group' | 'private'>(
    'private',
  );
  const [tools, setTools] = useState<string[]>([]);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [agentName, setAgentName] = useState('');
  const [agentVersion, setAgentVersion] = useState('');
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

  const canApply =
    Boolean(name.trim()) &&
    Boolean(goal.trim()) &&
    Boolean(instructions.trim()) &&
    !saving;

  if (!open) return null;

  async function ensureEphemeralActive(): Promise<{
    name: string;
    version: string;
    id: string;
  } | null> {
    if (sourceId && agentName && agentVersion) {
      return { name: agentName, version: agentVersion, id: sourceId };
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
        tools,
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
    setSourceId(created.source.id);
    setAgentName(created.source.name);
    setAgentVersion(created.source.version);
    setSessionId(`sess-${newId()}`);
    return {
      name: created.source.name,
      version: created.source.version,
      id: created.source.id,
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
          sessionId,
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div
        className={cn(
          'flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--aura-chat-border)] bg-white shadow-[var(--shadow-16)]',
        )}
        role="dialog"
        aria-label="에이전트 만들기"
      >
        <header className="flex items-center justify-between border-b border-[var(--aura-chat-border)] px-4 py-3">
          <h2 className="text-lg font-semibold text-[var(--aura-chat-ink)]">
            에이전트 만들기
          </h2>
          <Button
            type="button"
            size="sm"
            disabled={saving || !canApply}
            onClick={() => void onPublish()}
          >
            에이전트 배포
          </Button>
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
                <option value="public">모두 공개</option>
              </select>
            </label>
            <fieldset className="text-xs text-[var(--aura-chat-muted)]">
              <legend className="mb-1">도구 (ACL로 허용된 MCP · RAG=MCP)</legend>
              <div className="flex flex-wrap gap-2">
                {TOOL_OPTIONS.map((t) => (
                  <label
                    key={t}
                    className="inline-flex items-center gap-1 rounded border border-[var(--aura-chat-border)] bg-white px-2 py-1"
                  >
                    <input
                      type="checkbox"
                      checked={tools.includes(t)}
                      onChange={() => toggleTool(t)}
                    />
                    {t}
                  </label>
                ))}
              </div>
              <p className="mt-2 text-[11px] text-[var(--aura-chat-muted)]">
                API 키·연결 테스트는 Admin → Secrets에서 설정합니다.
              </p>
            </fieldset>
            <div className="mt-auto flex justify-between gap-2 pt-2">
              <Button type="button" variant="outline" onClick={onClose}>
                닫기
              </Button>
              <Button
                type="button"
                disabled={!canApply || Boolean(sourceId)}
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
