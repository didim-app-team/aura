import { useMemo, useState } from 'react';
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
          'flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-[var(--aura-chat-border)] bg-white shadow-lg',
        )}
        role="dialog"
        aria-label="Create agent"
      >
        <header className="flex items-center justify-between border-b border-[var(--aura-chat-border)] px-4 py-3">
          <h2 className="font-[family-name:var(--font-display)] text-lg font-semibold text-[var(--aura-chat-ink)]">
            Create agent
          </h2>
          <div className="flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              onClick={() => void onPublish()}
            >
              Publish
            </Button>
          </div>
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-2">
          <form
            className="flex flex-col gap-3 overflow-y-auto border-b border-[var(--aura-chat-border)] p-4 md:border-b-0 md:border-r"
            onSubmit={(e) => e.preventDefault()}
          >
            <label className="block text-xs text-[var(--aura-chat-muted)]">
              Name
              <input
                className="mt-1 h-9 w-full rounded-md border border-[var(--aura-chat-border)] px-2 text-sm"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={Boolean(sourceId)}
              />
            </label>
            <label className="block text-xs text-[var(--aura-chat-muted)]">
              Goal
              <textarea
                className="mt-1 min-h-[64px] w-full rounded-md border border-[var(--aura-chat-border)] px-2 py-1 text-sm"
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <label className="block text-xs text-[var(--aura-chat-muted)]">
              Instructions
              <textarea
                className="mt-1 min-h-[96px] w-full rounded-md border border-[var(--aura-chat-border)] px-2 py-1 text-sm"
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
              />
            </label>
            <label className="block text-xs text-[var(--aura-chat-muted)]">
              Creativity ({temperature.toFixed(1)})
              <input
                type="range"
                min={0}
                max={2}
                step={0.1}
                className="mt-2 w-full"
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
              />
            </label>
            <fieldset className="text-xs text-[var(--aura-chat-muted)]">
              <legend className="mb-1">Tools</legend>
              <div className="flex flex-wrap gap-2">
                {TOOL_OPTIONS.map((t) => (
                  <label
                    key={t}
                    className="inline-flex items-center gap-1 rounded border border-[var(--aura-chat-border)] px-2 py-1"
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
                API keys and connection tests live in Admin → Secrets.
              </p>
            </fieldset>
          </form>
          <div className="flex min-h-[320px] flex-col">
            <div className="border-b border-[var(--aura-chat-border)] px-4 py-2 text-xs font-medium text-[var(--aura-chat-muted)]">
              Agent test
              {agentName ? ` · ${agentName}@${agentVersion}` : ''}
            </div>
            <MessageThread
              messages={messages}
              busy={busy}
              emptyHint="Send a message to test the agent before publishing."
              onHitlResume={(id, _d, payload) => {
                if (!activeRunId) return;
                void client.hitlResume(activeRunId, id, payload);
              }}
            />
            {error ? (
              <p className="px-4 text-sm text-red-600" role="alert">
                {error}
              </p>
            ) : null}
            <Composer
              value={input}
              busy={busy}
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
  );
}
