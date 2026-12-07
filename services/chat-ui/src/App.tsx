import { ArrowLeft, MessageSquarePlus, Settings } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Composer } from '@/components/Composer';
import { CreateAgentModal } from '@/components/CreateAgentModal';
import { Gallery } from '@/components/Gallery';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { SettingsDrawer } from '@/components/SettingsDrawer';
import { Button } from '@/components/ui/button';
import { createAgUiClient } from '@/lib/ag-ui-client';
import {
  ensureDefaultFrontendTools,
  runFrontendTool,
} from '@/lib/frontend-tools';
import { newId } from '@/lib/id';
import { formatChatError } from '@/lib/settings';
import {
  getSource,
  listActiveAgents,
  type AgentSource,
} from '@/lib/sources';
import { cn } from '@/lib/utils';
import { useChatSettings } from '@/stores/settings';

type View = 'gallery' | 'chat';

export function App() {
  const tenantId = useChatSettings((s) => s.tenantId);
  const principalId = useChatSettings((s) => s.principalId);
  const adminBearer = useChatSettings((s) => s.adminBearer);
  const hydrate = useChatSettings((s) => s.hydrate);

  const [view, setView] = useState<View>('gallery');
  const [agents, setAgents] = useState<AgentSource[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [agentName, setAgentName] = useState('');
  const [agentVersion, setAgentVersion] = useState('');
  const [agentCfg, setAgentCfg] = useState<Record<string, unknown>>({});
  const [sessionId, setSessionId] = useState(() => `sess-${newId()}`);
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [abort, setAbort] = useState<AbortController | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [reasoning, setReasoning] = useState('');
  const lastSeqRef = useRef(0);
  const handledToolsRef = useRef(new Set<string>());
  const busyRef = useRef(false);
  const runIdRef = useRef<string | null>(null);

  const hasAgent = Boolean(agentName && agentVersion);

  useEffect(() => {
    hydrate();
    ensureDefaultFrontendTools();
  }, [hydrate]);

  async function refreshAgents() {
    setAgentsLoaded(false);
    const list = await listActiveAgents({ tenantId, adminBearer });
    setAgents(list);
    setAgentsLoaded(true);
  }

  useEffect(() => {
    let cancelled = false;
    setAgentsLoaded(false);
    listActiveAgents({ tenantId, adminBearer }).then((list) => {
      if (cancelled) return;
      setAgents(list);
      setAgentsLoaded(true);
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

  const reasoningOptions = useMemo(() => {
    const r = agentCfg.reasoning;
    if (Array.isArray(r)) return r.map(String);
    if (typeof r === 'string' && r.trim()) return [r];
    return [];
  }, [agentCfg]);

  async function selectAgent(a: AgentSource) {
    setAgentName(a.name);
    setAgentVersion(a.version);
    setSessionId(`sess-${newId()}`);
    setMessages([]);
    setError(null);
    setActiveRunId(null);
    runIdRef.current = null;
    lastSeqRef.current = 0;
    handledToolsRef.current = new Set();
    setView('chat');
    const full = await getSource({
      tenantId,
      adminBearer,
      sourceId: a.id,
    });
    setAgentCfg(full?.config || {});
    const opts = full?.config?.reasoning;
    if (Array.isArray(opts) && opts[0]) setReasoning(String(opts[0]));
    else if (typeof opts === 'string') setReasoning(opts);
    else setReasoning('');
  }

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
    busyRef.current = true;
    const ac = new AbortController();
    setAbort(ac);
    handledToolsRef.current = new Set();
    try {
      for await (const y of client.run(
        {
          agent: agentName,
          version: agentVersion,
          text,
          sessionId,
          forwardedProps: reasoning ? { reasoning } : undefined,
        },
        ac.signal,
      )) {
        setActiveRunId(y.runId);
        runIdRef.current = y.runId;
        lastSeqRef.current = y.lastSeq;
        setMessages((m) =>
          m.map((row) =>
            row.id === asstId ? { ...row, content: y.content } : row,
          ),
        );

        for (const part of y.content) {
          if (part.type !== 'tool-call') continue;
          if (part.status !== 'complete' && part.status !== 'running') continue;
          if (!part.argsText) continue;
          if (handledToolsRef.current.has(part.toolCallId)) continue;
          const ran = await runFrontendTool(
            part.toolName,
            safeJson(part.argsText),
          );
          if (!ran.ok) continue;
          handledToolsRef.current.add(part.toolCallId);
          await client.toolResult(y.runId, part.toolCallId, ran.result);
        }
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        setError(formatChatError(err));
      }
    } finally {
      setBusy(false);
      busyRef.current = false;
      setAbort(null);
    }
  }

  useEffect(() => {
    function onVis() {
      if (document.visibilityState !== 'visible') return;
      if (!busyRef.current || !runIdRef.current) return;
      const seq = lastSeqRef.current;
      if (seq <= 0) return;
      const runId = runIdRef.current;
      void (async () => {
        try {
          for await (const y of client.run(
            {
              agent: agentName,
              version: agentVersion,
              text: ' ',
              sessionId,
              afterSeq: seq,
            },
            undefined,
          )) {
            if (y.runId !== runId) continue;
            lastSeqRef.current = y.lastSeq;
            setMessages((m) => {
              const idx = [...m]
                .map((row, i) => ({ row, i }))
                .reverse()
                .find((x) => x.row.role === 'assistant')?.i;
              if (idx == null) return m;
              return m.map((row, i) =>
                i === idx ? { ...row, content: y.content } : row,
              );
            });
          }
        } catch {
          /* reconnect best-effort */
        }
      })();
    }
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [client, agentName, agentVersion, sessionId]);

  function onA2uiAction(surfaceId: string, payload: unknown) {
    if (!activeRunId) return;
    void client.a2uiAction(activeRunId, surfaceId, payload).catch((err) => {
      setError(formatChatError(err));
    });
  }

  function onHitlResume(
    interruptId: string,
    _decision: 'approve' | 'reject',
    payload?: unknown,
  ) {
    if (!activeRunId) return;
    void client.hitlResume(activeRunId, interruptId, payload).catch((err) => {
      setError(formatChatError(err));
    });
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
    busyRef.current = false;
    setAbort(null);
    setActiveRunId(null);
    runIdRef.current = null;
    lastSeqRef.current = 0;
    setSessionId(`sess-${newId()}`);
  }

  function onStop() {
    if (activeRunId) {
      void client.cancel(activeRunId).catch(() => undefined);
    }
    abort?.abort();
  }

  if (view === 'gallery') {
    return (
      <>
        <Gallery
          agents={agents}
          loaded={agentsLoaded}
          onSelect={(a) => void selectAgent(a)}
          onCreate={() => setCreateOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <CreateAgentModal
          open={createOpen}
          tenantId={tenantId}
          principalId={principalId}
          adminBearer={adminBearer}
          onClose={() => setCreateOpen(false)}
          onPublished={(a) => {
            void refreshAgents().then(() =>
              selectAgent({
                id: a.id,
                name: a.name,
                version: a.version,
                status: 'active',
                kind: 'agent',
                ephemeral: false,
              }),
            );
          }}
        />
        <SettingsDrawer
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
        />
      </>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-[var(--aura-chat-bg)]">
      <header className="flex flex-wrap items-center gap-3 border-b border-[var(--aura-chat-border)] bg-[var(--aura-chat-surface)] px-4 py-3 backdrop-blur">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            onNewChat();
            setView('gallery');
          }}
        >
          <ArrowLeft className="size-3.5" />
          Agents
        </Button>
        <div className="min-w-0 flex-1">
          <h1 className="font-[family-name:var(--font-display)] text-xl font-semibold tracking-tight text-[var(--aura-chat-ink)]">
            Aura Chat
          </h1>
          <p className="truncate text-xs text-[var(--aura-chat-muted)]">
            {hasAgent ? `${agentName} @ ${agentVersion}` : 'No agent'}
          </p>
        </div>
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
          emptyHint={
            !hasAgent
              ? 'Select an agent from the gallery.'
              : 'Start a conversation with the selected agent.'
          }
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
          onSend={() => void onSend()}
          onStop={onStop}
          reasoningOptions={reasoningOptions}
          reasoning={reasoning}
          onReasoningChange={setReasoning}
        />
      </main>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
      />
      <CreateAgentModal
        open={createOpen}
        tenantId={tenantId}
        principalId={principalId}
        adminBearer={adminBearer}
        onClose={() => setCreateOpen(false)}
        onPublished={() => void refreshAgents()}
      />
    </div>
  );
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
