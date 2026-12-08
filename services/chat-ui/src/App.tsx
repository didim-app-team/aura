import { useEffect, useMemo, useRef, useState } from 'react';
import { Composer } from '@/components/Composer';
import { CreateAgentModal } from '@/components/CreateAgentModal';
import { ErrorToast } from '@/components/ErrorToast';
import { Gallery } from '@/components/Gallery';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { SettingsDrawer } from '@/components/SettingsDrawer';
import { ChatShell } from '@/components/shell/ChatShell';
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
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [agentName, setAgentName] = useState('');
  const [agentVersion, setAgentVersion] = useState('');
  const [agentCfg, setAgentCfg] = useState<Record<string, unknown>>({});
  const [sessionId, setSessionId] = useState(() => `sess-${newId()}`);
  const [input, setInput] = useState('');
  const [heroInput, setHeroInput] = useState('');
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
    const rOpts = full?.config?.reasoning;
    if (Array.isArray(rOpts) && rOpts[0]) setReasoning(String(rOpts[0]));
    else if (typeof rOpts === 'string') setReasoning(rOpts);
    else setReasoning('');
  }

  async function onSendWithText(
    textRaw: string,
    override?: { agent: string; version: string; sessionId: string },
  ) {
    const text = textRaw.trim();
    const agent = override?.agent ?? agentName;
    const version = override?.version ?? agentVersion;
    const sid = override?.sessionId ?? sessionId;
    if (!text || busy || !agent || !version) return;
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
          agent,
          version,
          text,
          sessionId: sid,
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

  async function onSend() {
    await onSendWithText(input);
  }

  async function onHeroSend() {
    const text = heroInput.trim();
    if (!text || agents.length === 0) return;
    const target = agents[0];
    const sid = `sess-${newId()}`;
    setHeroInput('');
    setAgentName(target.name);
    setAgentVersion(target.version);
    setSessionId(sid);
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
      sourceId: target.id,
    });
    setAgentCfg(full?.config || {});
    await onSendWithText(text, {
      agent: target.name,
      version: target.version,
      sessionId: sid,
    });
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

  function goGallery() {
    onNewChat();
    setView('gallery');
  }

  return (
    <>
      <ChatShell
        title={view === 'chat' ? agentName || 'Aura' : undefined}
        onNewChat={view === 'chat' ? onNewChat : undefined}
        onOpenSettings={() => setSettingsOpen(true)}
        onLogoClick={goGallery}
        sidebarSearch={sidebarSearch}
        onSidebarSearchChange={setSidebarSearch}
      >
        {view === 'gallery' ? (
          <Gallery
            agents={agents}
            loaded={agentsLoaded}
            search={sidebarSearch}
            onSelect={(a) => void selectAgent(a)}
            onCreate={() => setCreateOpen(true)}
            heroInput={heroInput}
            onHeroInputChange={setHeroInput}
            onHeroSend={onHeroSend}
          />
        ) : (
          <div className="mx-auto flex h-full w-full max-w-3xl flex-col overflow-hidden rounded-xl bg-[var(--aura-chat-bg)]">
            <MessageThread
              messages={messages}
              busy={busy}
              emptyHint={
                !hasAgent
                  ? '갤러리에서 에이전트를 선택하세요.'
                  : '메시지를 입력해 대화를 시작하세요.'
              }
              onA2uiAction={onA2uiAction}
              onHitlResume={onHitlResume}
            />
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
          </div>
        )}
      </ChatShell>

      {error ? (
        <ErrorToast message={error} onClose={() => setError(null)} />
      ) : null}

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

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
