import { MessageSquarePlus, Settings } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Composer } from '@/components/Composer';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { SettingsDrawer } from '@/components/SettingsDrawer';
import { Button } from '@/components/ui/button';
import { createAgUiClient } from '@/lib/ag-ui-client';
import { newId } from '@/lib/id';
import { formatChatError } from '@/lib/settings';
import { listActiveAgents, type AgentSource } from '@/lib/sources';
import { cn } from '@/lib/utils';
import { useChatSettings } from '@/stores/settings';

const NONE_VALUE = '';

export function App() {
  const tenantId = useChatSettings((s) => s.tenantId);
  const principalId = useChatSettings((s) => s.principalId);
  const adminBearer = useChatSettings((s) => s.adminBearer);
  const hydrate = useChatSettings((s) => s.hydrate);

  const [agents, setAgents] = useState<AgentSource[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agentName, setAgentName] = useState('');
  const [agentVersion, setAgentVersion] = useState('');
  const [sessionId, setSessionId] = useState(() => `sess-${newId()}`);
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [abort, setAbort] = useState<AbortController | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const hasAgent = Boolean(agentName && agentVersion);

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  useEffect(() => {
    let cancelled = false;
    setAgentsLoaded(false);
    listActiveAgents({ tenantId, adminBearer }).then((list) => {
      if (cancelled) return;
      setAgents(list);
      setAgentsLoaded(true);
      if (list[0]) {
        setAgentName(list[0].name);
        setAgentVersion(list[0].version);
      } else {
        setAgentName('');
        setAgentVersion('');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [tenantId, adminBearer]);

  const client = useMemo(
    () =>
      createAgUiClient({
        gatewayBase: '/agent',
        headers: { tenantId, principalId },
      }),
    [tenantId, principalId],
  );

  async function onSend() {
    const text = input.trim();
    if (!text || busy || !hasAgent) return;
    setError(null);
    setInput('');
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
    setActiveRunId(null);
    try {
      for await (const y of client.run(
        {
          agent: agentName,
          version: agentVersion,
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

  function onA2uiAction(surfaceId: string, payload: unknown) {
    if (!activeRunId) return;
    void client.a2uiAction(activeRunId, surfaceId, payload).catch((err) => {
      setError(formatChatError(err));
    });
  }

  function onHitlResume(interruptId: string) {
    if (!activeRunId) return;
    void client.hitlResume(activeRunId, interruptId).catch((err) => {
      setError(formatChatError(err));
    });
  }

  function onAgentChange(value: string) {
    if (!value) {
      setAgentName('');
      setAgentVersion('');
      setSessionId(`sess-${newId()}`);
      return;
    }
    const [name, version] = value.split('::');
    setAgentName(name || '');
    setAgentVersion(version || '');
    setSessionId(`sess-${newId()}`);
  }

  function onNewChat() {
    if (activeRunId) {
      void client.cancel(activeRunId).catch(() => undefined);
    }
    abort?.abort();
    setMessages([]);
    setError(null);
    setInput('');
    setBusy(false);
    setAbort(null);
    setActiveRunId(null);
    setSessionId(`sess-${newId()}`);
  }

  function onStop() {
    if (activeRunId) {
      void client.cancel(activeRunId).catch(() => undefined);
    }
    abort?.abort();
  }

  const selectValue = hasAgent ? `${agentName}::${agentVersion}` : NONE_VALUE;
  const emptyHint = !agentsLoaded
    ? 'Loading agents…'
    : agents.length === 0
      ? 'No active agents. Activate one in Admin, then refresh.'
      : !hasAgent
        ? 'Select an agent to start chatting.'
        : 'Start a conversation with the selected agent.';

  return (
    <div className="flex min-h-screen flex-col bg-[radial-gradient(circle_at_top_left,_#eef2ff,_transparent_42%),linear-gradient(165deg,#f8fafc,#e2e8f0)]">
      <header className="flex flex-wrap items-center gap-3 border-b border-neutral-200/80 bg-white/70 px-4 py-3 backdrop-blur">
        <div className="min-w-0 flex-1">
          <h1 className="font-[family-name:var(--font-display)] text-xl font-semibold tracking-tight text-neutral-900">
            Aura Chat
          </h1>
          <p className="text-xs text-neutral-500">Gateway invoke + SSE (AG-UI)</p>
        </div>
        <label className="flex items-center gap-2 text-xs text-neutral-500">
          <span className="shrink-0">Agent</span>
          <select
            className="h-9 min-w-[12rem] rounded-md border border-neutral-300 bg-white px-2 text-sm text-neutral-900"
            value={selectValue}
            onChange={(e) => onAgentChange(e.target.value)}
            disabled={!agentsLoaded || agents.length === 0}
          >
            <option value={NONE_VALUE}>None</option>
            {agents.map((a) => (
              <option key={a.id} value={`${a.name}::${a.version}`}>
                {a.name} @ {a.version}
              </option>
            ))}
          </select>
        </label>
        <Button type="button" variant="outline" size="sm" onClick={onNewChat}>
          <MessageSquarePlus className="size-3.5" />
          New chat
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setSettingsOpen(true)}
        >
          <Settings className="size-3.5" />
          Settings
        </Button>
      </header>

      <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col overflow-hidden">
        <MessageThread
          messages={messages}
          busy={busy}
          emptyHint={emptyHint}
          onA2uiAction={onA2uiAction}
          onHitlResume={onHitlResume}
        />
        {error && (
          <p className={cn('px-4 text-sm text-red-600')} role="alert">
            {error}
          </p>
        )}
        <Composer
          value={input}
          busy={busy}
          disabled={!hasAgent}
          onChange={setInput}
          onSend={onSend}
          onStop={onStop}
        />
      </main>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
