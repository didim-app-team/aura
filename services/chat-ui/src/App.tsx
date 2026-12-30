import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChangePasswordForm } from '@/components/ChangePasswordForm';
import { ChatStarterView, useChatStarter } from '@/components/ChatStarter';
import { Composer } from '@/components/Composer';
import { CreateAgentModal } from '@/components/CreateAgentModal';
import { DragOverlay } from '@/components/DragOverlay';
import { Drawer } from '@/components/Drawer';
import { ErrorToast } from '@/components/ErrorToast';
import { Gallery } from '@/components/Gallery';
import { LoginForm } from '@/components/LoginForm';
import { AttachmentTray } from '@/components/AttachmentTray';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { SessionExpiredDialog } from '@/components/SessionExpiredDialog';
import { SettingsDrawer } from '@/components/SettingsDrawer';
import { McpInputsPanel } from '@/components/McpInputsPanel';
import { MySecretsPanel } from '@/components/MySecretsPanel';
import { checkMyInputs, type MissingInput } from '@/lib/my-inputs';
import { StatePanel } from '@/components/StatePanel';
import { ChatShell } from '@/components/shell/ChatShell';
import { decisionError } from '@/lib/tool-approval';
import { createAgUiClient, type AgUiContentPart } from '@/lib/ag-ui-client';
import { toastMessageForApiError } from '@/lib/api-error';
import {
  type AuthModeInfo,
  type ChatSession,
  clearSession,
  fetchAuthMode,
  isAuthExpiredError,
  isSessionExpired,
  loadSession,
  msUntilSessionExpiry,
  logoutPathForMode,
  resolveApiBearer,
} from '@/lib/auth-session';
import {
  ensureDefaultFrontendTools,
  isFrontendToolCallable,
  runFrontendTool,
} from '@/lib/frontend-tools';
import { agentDisplayName, agentLabelByName, heroAgent } from '@/lib/agent-name';
import { newId } from '@/lib/id';
import { formatChatError, isChatLabMode } from '@/lib/settings';
import {
  toInvokeAttachments,
  uploadAttachmentFiles,
  type AttachmentRef,
} from '@/lib/attachments';
import {
  hideChatHistory,
  hydrateChatHistory,
  listChatHistory,
  mergeChatHistory,
  renameChatHistory,
  restoredContent,
  resummarizeChatHistory,
  touchChatHistory,
  type ChatHistoryItem,
} from '@/lib/chat-history';
import { listFavorites, toggleFavorite } from '@/lib/favorites';
import {
  listFeedback,
  toggleFeedback,
  type FeedbackRating,
} from '@/lib/feedback';
import {
  fetchMe,
  listMyGroups,
  logoutChat,
  patchMeDisplayName,
  retireOwnedAgent,
  retireErrorMessage,
  setAgentVisibility,
  type MePrincipal,
  type MyGroup,
} from '@/lib/self-service';
import {
  getSource,
  listActiveAgents,
  type AgentSource,
} from '@/lib/sources';
import { emptyChatHint, showsStarter, starterTarget, summaryRestoreText } from '@/lib/chat-starter';
import { resolveDraftSelection } from '@/lib/builder-draft';
import { buildInvokeMessages } from '@/lib/conversation-history';
import { activeAgentVersion, agentIconForHistory, collapseReplacedAgents, latestAgentVersion, replaceAgentIcon } from '@/lib/agent-version';
import { useChatSettings } from '@/stores/settings';

type View = 'gallery' | 'chat';

const SESSION_EXPIRED_NOTICE =
  '세션이 만료되어 로그아웃되었습니다. 다시 로그인해 주세요.';

export function App() {
  const settingsTenantId = useChatSettings((s) => s.tenantId);
  const settingsPrincipalId = useChatSettings((s) => s.principalId);
  const settingsBearer = useChatSettings((s) => s.adminBearer);
  const hydrate = useChatSettings((s) => s.hydrate);

  const [session, setSession] = useState<ChatSession | null>(null);
  const [authMode, setAuthMode] = useState<AuthModeInfo | null>(null);
  /** Session still held but `exp` passed / API said 401 → ask to re-login. */
  const [sessionExpired, setSessionExpired] = useState(false);
  /** Login screen banner after an expiry (cleared on successful login). */
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [secretsOpen, setSecretsOpen] = useState(false);
  /** Pre-chat check: required MCP inputs I still need to fill (bundle-inputs §6.4). */
  const [missingInputs, setMissingInputs] = useState<MissingInput[]>([]);
  const [view, setView] = useState<View>('gallery');
  const [agents, setAgents] = useState<AgentSource[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [sidebarSearch, setSidebarSearch] = useState('');
  const [agentName, setAgentName] = useState('');
  const [agentVersion, setAgentVersion] = useState('');
  const [agentCfg, setAgentCfg] = useState<Record<string, unknown>>({});
  const [sessionId, setSessionId] = useState(() => `sess-${newId()}`);
  const [input, setInput] = useState('');
  const composerRef = useRef<HTMLTextAreaElement>(null);
  /** Session opened as a new conversation; null once History is opened. */
  const [freshSessionId, setFreshSessionId] = useState<string | null>(null);
  const [openedAgent, setOpenedAgent] = useState<AgentSource | null>(null);
  const [heroInput, setHeroInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [abort, setAbort] = useState<AbortController | null>(null);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  /** My saved draft resumed in the builder. */
  const [resumeDraft, setResumeDraft] = useState<AgentSource | null>(null);
  const selectSeqRef = useRef(0);
  /** Existing agent shown in the builder's edit mode (header ⋮ → 에이전트 설정). */
  const [settingsAgent, setSettingsAgent] = useState<AgentSource | null>(null);
  const [reasoning, setReasoning] = useState('');
  const [favorites, setFavorites] = useState<Set<string>>(() => new Set());
  const [history, setHistory] = useState<ChatHistoryItem[]>([]);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<AttachmentRef[]>([]);
  const [feedbackByMessage, setFeedbackByMessage] = useState<
    Map<string, FeedbackRating>
  >(() => new Map());
  const [me, setMe] = useState<MePrincipal | null>(null);
  const [myGroups, setMyGroups] = useState<MyGroup[]>([]);
  const [agentState, setAgentState] = useState<unknown>(null);
  const lastSeqRef = useRef(0);
  const shownRef = useRef<AgUiContentPart[]>([]);
  /** Run whose end came over the re-subscribed stream; the first stream breaking off is then no news. */
  const endedRunRef = useRef<string | null>(null);
  const handledToolsRef = useRef(new Set<string>());
  const busyRef = useRef(false);
  const runIdRef = useRef<string | null>(null);
  const historyTimersRef = useRef<number[]>([]);
  const hasAgent = Boolean(agentName && agentVersion);
  const agentLabel = useMemo(() => agentLabelByName(agents), [agents]);
  const agentIconOf = useMemo(() => agentIconForHistory(agents), [agents]);
  const currentAgent = useMemo(
    () =>
      agents.find((a) => a.name === agentName && a.version === agentVersion) ??
      null,
    [agents, agentName, agentVersion],
  );

  useEffect(() => {
    hydrate();
    ensureDefaultFrontendTools();
    const stored = loadSession();
    if (stored && isSessionExpired(stored)) {
      // Reopened after `exp`: drop the stale token instead of firing 401s.
      clearSession();
      setSession(null);
      setLoginNotice(SESSION_EXPIRED_NOTICE);
    } else {
      setSession(stored);
    }
    void fetchAuthMode().then(setAuthMode);
  }, [hydrate]);

  const labMode = isChatLabMode();
  const tenantId = labMode
    ? settingsTenantId
    : session?.tenantId || settingsTenantId;
  const principalId = labMode
    ? settingsPrincipalId
    : session?.principalId || settingsPrincipalId;
  const adminBearer =
    resolveApiBearer({
      session: labMode ? null : session,
      adminBearer: settingsBearer,
    }) ?? '';

  // Never the ops bearer: it is not a person.
  const gatewayToken = labMode ? undefined : session?.token;

  const refreshMissingInputs = useCallback(async () => {
    if (!tenantId || !principalId || !agentName || !agentVersion) {
      setMissingInputs([]);
      return;
    }
    try {
      setMissingInputs(
        await checkMyInputs({ tenantId, principalId, adminBearer, agent: agentName, version: agentVersion }),
      );
    } catch {
      // Advisory only — the tool error at run time is the last line of defence.
      setMissingInputs([]);
    }
  }, [tenantId, principalId, adminBearer, agentName, agentVersion]);

  useEffect(() => {
    void refreshMissingInputs();
  }, [refreshMissingInputs]);

  // Proactive: open the dialog the moment the JWT `exp` passes.
  useEffect(() => {
    if (labMode || !session) return;
    const ms = msUntilSessionExpiry(session);
    if (ms === null) return;
    // setTimeout caps at ~24.8 days; longer tokens rely on the 401 path.
    if (ms > 2_147_000_000) return;
    const t = window.setTimeout(() => setSessionExpired(true), ms);
    return () => window.clearTimeout(t);
  }, [labMode, session]);

  /** 401 with a held session = expired/revoked token → dialog, not a toast. */
  function handleSessionExpiry(err: unknown): boolean {
    if (labMode || !session || !isAuthExpiredError(err)) return false;
    setSessionExpired(true);
    return true;
  }

  function reportApiError(err: unknown) {
    if (handleSessionExpiry(err)) return;
    setError(toastMessageForApiError(err));
  }

  function reportChatError(err: unknown) {
    if (handleSessionExpiry(err)) return;
    setError(formatChatError(err));
  }

  function relogin() {
    setSessionExpired(false);
    setError(null);
    if (authMode?.mode === 'oidc') {
      logoutChat({ authPath: logoutPathForMode(authMode) });
      return;
    }
    // local: keep the current thread; LoginForm replaces the shell in place.
    clearSession();
    setSession(null);
    setLoginNotice(SESSION_EXPIRED_NOTICE);
  }

  const showLocalLogin =
    !labMode && authMode?.mode === 'local' && !session;
  const redirectOidc =
    !labMode && authMode?.mode === 'oidc' && !session;

  useEffect(() => {
    if (!redirectOidc || !authMode) return;
    window.location.assign(authMode.oauth2Path || '/oauth2/');
  }, [redirectOidc, authMode]);

  async function refreshAgents() {
    setAgentsLoaded(false);
    try {
      const list = await listActiveAgents({
        tenantId,
        principalId,
        adminBearer,
        includeEphemeral: true,
      });
      setAgents(collapseReplacedAgents(list));
    } catch (err) {
      setAgents([]);
      reportApiError(err);
    } finally {
      setAgentsLoaded(true);
    }
  }

  useEffect(() => {
    if (showLocalLogin || redirectOidc) return;
    if (!tenantId || !principalId) return;
    let cancelled = false;
    setAgentsLoaded(false);
    listActiveAgents({
      tenantId,
      principalId,
      adminBearer,
      includeEphemeral: true,
    })
      .then((list) => {
        if (cancelled) return;
        setAgents(collapseReplacedAgents(list));
        setAgentsLoaded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        setAgents([]);
        setAgentsLoaded(true);
        reportApiError(err);
      });
    listChatHistory({ tenantId, principalId, adminBearer })
      .then((rows) => {
        if (!cancelled) setHistory(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        setHistory([]);
        reportApiError(err);
      });
    listFavorites({ tenantId, principalId, adminBearer })
      .then((set) => {
        if (!cancelled) setFavorites(set);
      })
      .catch((err) => {
        if (cancelled) return;
        setFavorites(new Set());
        reportApiError(err);
      });
    fetchMe({ tenantId, principalId, adminBearer }).then((p) => {
      if (!cancelled) setMe(p);
    });
    listMyGroups({ tenantId, principalId, adminBearer })
      .then((g) => {
        if (!cancelled) setMyGroups(g);
      })
      .catch((err) => {
        if (cancelled) return;
        setMyGroups([]);
        reportApiError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId, adminBearer, principalId, showLocalLogin, redirectOidc]);

  useEffect(() => {
    let cancelled = false;
    listFeedback({ tenantId, principalId, adminBearer, sessionId }).then(
      (map) => {
        if (!cancelled) setFeedbackByMessage(map);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [tenantId, adminBearer, principalId, sessionId]);

  const client = useMemo(
    () =>
      createAgUiClient({
        gatewayBase: '/agent',
        headers: { tenantId, principalId, token: gatewayToken },
      }),
    [tenantId, principalId, gatewayToken],
  );

  const reasoningOptions = useMemo(() => {
    const r = agentCfg.reasoning;
    if (Array.isArray(r)) return r.map(String);
    if (typeof r === 'string' && r.trim()) return [r];
    return [];
  }, [agentCfg]);

  const starterShown = view === 'chat' && showsStarter({ freshSessionId, sessionId, hasAgent, messageCount: messages.length });
  const starter = useChatStarter({
    target: starterTarget(agents, agentName, activeAgentVersion(agents, agentName, agentVersion), openedAgent),
    name: agentLabel(agentName),
    active: starterShown,
    sessionId,
    tenantId,
    adminBearer,
  });

  async function selectAgent(a: AgentSource) {
    const sid = `sess-${newId()}`;
    setAgentName(a.name);
    setAgentVersion(a.version);
    setSessionId(sid);
    setFreshSessionId(sid);
    setOpenedAgent(a);
    setMessages([]);
    setError(null);
    setActiveRunId(null);
    runIdRef.current = null;
    lastSeqRef.current = 0;
    setAgentState(null);
    handledToolsRef.current = new Set();
    setView('chat');
    const read = getSource({
      tenantId,
      adminBearer,
      sourceId: a.id,
    });
    starter.share(a.id, read);
    const full = await read;
    setAgentCfg(full?.config || {});
    const rOpts = full?.config?.reasoning;
    if (Array.isArray(rOpts) && rOpts[0]) setReasoning(String(rOpts[0]));
    else if (typeof rOpts === 'string') setReasoning(rOpts);
    else setReasoning('');
  }

  /** My builder drafts reopen in the builder; everything else opens the chat. */
  async function onSelectCard(a: AgentSource) {
    const seq = ++selectSeqRef.current;
    const pick = await resolveDraftSelection({ tenantId, principalId, adminBearer, agent: a });
    if (seq !== selectSeqRef.current) return;
    if (pick.kind === 'error') {
      setError('초안을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } else if (pick.kind === 'resume') {
      setError(null);
      setResumeDraft(pick.draft);
      setCreateOpen(true);
    } else {
      await selectAgent(a);
    }
  }

  async function onAttachFiles(files: File[]) {
    setAttachNote('첨부 업로드 중…');
    const r = await uploadAttachmentFiles({
      tenantId,
      principalId,
      adminBearer,
      existingCount: attachments.length,
      files,
    });
    if (!r.ok) {
      setAttachNote(`첨부 거부: ${r.error}`);
      return;
    }
    setAttachments((prev) => [...prev, ...r.refs]);
    // The tray above the composer lists them; the note is only for progress/errors.
    setAttachNote(null);
  }

  function onRemoveAttachment(index: number) {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  }

  function onClearAttachments() {
    setAttachments([]);
    setAttachNote(null);
  }

  useEffect(
    () => () => {
      for (const t of historyTimersRef.current) window.clearTimeout(t);
    },
    [],
  );

  /** memory-capture stores the session row a few seconds after the run ends. */
  function scheduleHistoryRefresh() {
    for (const t of historyTimersRef.current) window.clearTimeout(t);
    historyTimersRef.current = [3000, 10000].map((ms) =>
      window.setTimeout(() => {
        listChatHistory({ tenantId, principalId, adminBearer })
          .then((rows) =>
            setHistory((local) => mergeChatHistory(rows, local, Date.now())),
          )
          .catch(() => {});
      }, ms),
    );
  }

  async function onSendWithText(
    textRaw: string,
    override?: { agent: string; version: string; sessionId: string },
  ) {
    const text = textRaw.trim();
    const agent = override?.agent ?? agentName;
    const version = activeAgentVersion(agents, agent, override?.version ?? agentVersion);
    if (!override && version !== agentVersion) setAgentVersion(version);
    const sid = override?.sessionId ?? sessionId;
    const invokeAttachments = toInvokeAttachments(attachments);
    if ((!text && invokeAttachments.length === 0) || busy || busyRef.current || !agent || !version)
      return;
    setError(null);
    setInput('');
    setAttachments([]);
    setAttachNote(null);
    const displayText =
      text ||
      (invokeAttachments.length
        ? `(첨부 ${invokeAttachments.length}건)`
        : '');
    // Prior turns of this thread → AG-UI messages (LLM history). An override starts a
    // new session (gallery hero) whose thread was just reset; the closure's `messages`
    // still holds the previous thread there, so send none.
    const invokeMessages = buildInvokeMessages(override ? [] : messages, text);
    const sentAttachments = attachments
      .filter((a) => a.meta)
      .map(({ name, contentType, size }) => ({ name, contentType, size }));
    const userMsg: ChatMessage = {
      id: newId(),
      role: 'user',
      // Attachment-only turns show just the file cards, not the placeholder.
      content: [{ type: 'text', text: sentAttachments.length ? text : displayText }],
      ...(sentAttachments.length ? { attachments: sentAttachments } : {}),
    };
    const asstId = newId();
    setMessages((m) => [
      ...m,
      userMsg,
      { id: asstId, role: 'assistant', content: [], createdAt: Date.now() },
    ]);
    setHistory((rows) =>
      touchChatHistory(rows, {
        sessionId: sid,
        title: displayText,
        agentName: agent,
        agentVersion: version,
        nowIso: new Date().toISOString(),
      }),
    );
    setBusy(true);
    busyRef.current = true;
    const ac = new AbortController();
    setAbort(ac);
    handledToolsRef.current = new Set();
    try {
      // The owner may have redeployed from another page since this list was loaded.
      const latest = await latestAgentVersion({ tenantId, principalId, adminBearer, agents, name: agent, version });
      if (ac.signal.aborted) return;
      if (latest.agents) adoptAgents(latest.agents);
      if (latest.version !== version) {
        setAgentVersion(latest.version);
        setHistory((rows) => rows.map((r) => (r.sessionId === sid ? { ...r, agentVersion: latest.version } : r)));
      }
      for await (const y of client.run(
        {
          agent,
          version: latest.version,
          text: text || displayText,
          sessionId: sid,
          messages: invokeMessages,
          attachments: invokeAttachments,
          forwardedProps: reasoning ? { reasoning } : undefined,
        },
        ac.signal,
      )) {
        if (y.end === 'broken' && endedRunRef.current === y.runId) break;
        setActiveRunId(y.runId);
        runIdRef.current = y.runId;
        lastSeqRef.current = y.lastSeq;
        shownRef.current = y.content;
        setMessages((m) =>
          m.map((row) =>
            row.id === asstId ? { ...row, content: y.content } : row,
          ),
        );
        if (y.state != null) setAgentState(y.state);

        for (const part of y.content) {
          if (!isFrontendToolCallable(part)) continue;
          if (part.type !== 'tool-call') continue;
          if (handledToolsRef.current.has(part.toolCallId)) continue;
          const ran = await runFrontendTool(
            part.toolName,
            safeJson(part.argsText || ''),
          );
          if (!ran.ok) continue;
          handledToolsRef.current.add(part.toolCallId);
          await client.toolResult(y.runId, part.toolCallId, ran.result);
        }
      }
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        reportChatError(err);
      }
    } finally {
      setBusy(false);
      busyRef.current = false;
      setAbort(null);
      scheduleHistoryRefresh();
    }
  }

  async function onSend() {
    await onSendWithText(input);
  }

  async function onHeroSend() {
    const text = heroInput.trim();
    const target = heroAgent(agents);
    if ((!text && attachments.length === 0) || !target) return;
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
    setAgentState(null);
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

  /** Take a list read in the background; favorites follow a replaced version. */
  function adoptAgents(list: AgentSource[]) {
    const known = new Set(agents.map((a) => a.id));
    setAgents(list);
    if (list.some((a) => a.replaces?.length && !known.has(a.id))) {
      void listFavorites({ tenantId, principalId, adminBearer }).then(setFavorites).catch(() => {});
    }
  }

  useEffect(() => {
    if (!tenantId || !principalId || !agentsLoaded) return;
    function onBack() {
      if (document.visibilityState !== 'visible' || busyRef.current) return;
      void latestAgentVersion({ tenantId, principalId, adminBearer, agents, name: agentName, version: agentVersion }).then(
        (latest) => {
          if (!latest.agents || busyRef.current) return;
          adoptAgents(latest.agents);
          if (latest.version !== agentVersion) {
            setAgentVersion((v) => (v === agentVersion ? latest.version : v));
          }
        },
      );
    }
    document.addEventListener('visibilitychange', onBack);
    return () => document.removeEventListener('visibilitychange', onBack);
  }, [tenantId, principalId, adminBearer, agents, agentsLoaded, agentName, agentVersion]);

  useEffect(() => {
    function onVis() {
      if (document.visibilityState !== 'visible') return;
      if (!busyRef.current || !runIdRef.current) return;
      const seq = lastSeqRef.current;
      if (seq <= 0) return;
      const runId = runIdRef.current;
      void (async () => {
        try {
          for await (const y of client.subscribeRun(runId, seq, undefined, shownRef.current)) {
            // The first stream says so itself if it broke off too.
            if (y.end === 'broken' || runIdRef.current !== runId) return;
            if (y.end) endedRunRef.current = runId;
            lastSeqRef.current = y.lastSeq;
            shownRef.current = y.content;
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
            if (y.state != null) setAgentState(y.state);
          }
        } catch {
          /* reconnect best-effort */
        }
      })();
    }
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [client]);

  function onA2uiAction(surfaceId: string, payload: unknown) {
    if (!activeRunId) return;
    void client.a2uiAction(activeRunId, surfaceId, payload).catch((err) => {
      reportChatError(err);
    });
  }

  async function onHitlResume(interruptId: string, payload: unknown): Promise<void> {
    if (!activeRunId) throw new Error('run_id_missing');
    try {
      await client.hitlResume(activeRunId, interruptId, payload);
    } catch (err) {
      // The card explains a refused decision itself.
      if (!decisionError(err)) reportChatError(err);
      throw err;
    }
  }

  function onToggleFavorite(id: string) {
    const currentlyFavorite = favorites.has(id);
    setFavorites((prev) => {
      const next = new Set(prev);
      if (currentlyFavorite) next.delete(id);
      else next.add(id);
      return next;
    });
    void toggleFavorite({
      tenantId,
      principalId,
      adminBearer,
      sourceMetaId: id,
      currentlyFavorite,
    }).then((ok) => {
      if (ok) return;
      setFavorites((prev) => {
        const next = new Set(prev);
        if (currentlyFavorite) next.add(id);
        else next.delete(id);
        return next;
      });
    });
  }

  async function onSaveAgentVisibility(
    agent: AgentSource,
    visibility: 'private' | 'group' | 'tenant',
  ): Promise<boolean> {
    if (visibility === 'group' && myGroups.length === 0) {
      window.alert('소속 그룹이 없어 그룹 공개로 설정할 수 없습니다.');
      return false;
    }
    // Hidden older versions follow, so narrowing access does not expose them.
    for (const sourceId of [...(agent.replacedIds ?? []), agent.id]) {
      const ok = await setAgentVisibility({
        tenantId,
        principalId,
        adminBearer,
        sourceId,
        visibility,
        groupId: visibility === 'group' ? myGroups[0]?.id : undefined,
      });
      if (!ok) return false;
    }
    void refreshAgents();
    return true;
  }

  /** null = saved on a new version · string = message to show in the builder. */
  async function onSaveAgentIcon(agent: AgentSource, icon: string): Promise<string | null> {
    const res = await replaceAgentIcon({ tenantId, principalId, adminBearer, agent, icon });
    if (!res.ok) {
      if (res.error === 'inherit_unsupported') return '이 에이전트는 관리자 설정이 있어 아이콘을 바꿀 수 없어요.';
      if (res.error === 'inherit_superseded' || res.error === 'inherit_not_published') {
        void refreshAgents();
        return '에이전트가 이미 변경되었어요. 새로고침한 뒤 다시 시도해 주세요.';
      }
      return '아이콘을 변경하지 못했습니다.';
    }
    await onAgentReplaced(agent, res.agent);
    return null;
  }

  /** Move this page to the version that replaced `agent` (`next` null = replaced elsewhere). */
  async function onAgentReplaced(agent: AgentSource, next: AgentSource | null): Promise<void> {
    const [list, favs] = await Promise.all([
      listActiveAgents({ tenantId, principalId, adminBearer, includeEphemeral: true })
        .then(collapseReplacedAgents)
        .catch(() => null),
      listFavorites({ tenantId, principalId, adminBearer }).catch(() => null),
    ]);
    const now = next
      ? (list?.find((a) => a.id === next.id) ?? next)
      : list?.find((a) => a.name === agent.name && a.version === activeAgentVersion(list, agent.name, agent.version));
    if (!now) return;
    setAgents((prev) => list ?? prev.map((a) => (a.id === agent.id ? now : a)));
    if (favs) setFavorites(favs);
    if (agent.name === agentName && agent.version === agentVersion) setAgentVersion(now.version);
    setSettingsAgent((cur) => (cur?.id === agent.id ? now : cur));
  }

  /** null = deleted · string = message to show in the builder. */
  async function onDeleteAgent(agent: AgentSource): Promise<string | null> {
    // Hidden older versions go first, or one of them would take this card's place.
    for (const sourceId of [...(agent.replacedIds ?? []), agent.id]) {
      const res = await retireOwnedAgent({ tenantId, principalId, adminBearer, sourceId });
      if (!res.ok && !(sourceId !== agent.id && res.error === 'status_not_active')) {
        return retireErrorMessage(res);
      }
    }
    void refreshAgents();
    if (agent.name === agentName && agent.version === agentVersion) goGallery();
    return null;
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
    setAgentState(null);
    const sid = `sess-${newId()}`;
    setSessionId(sid);
    setFreshSessionId(sid);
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

  if (!labMode && authMode === null) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[var(--aura-chat-muted)]">
        AuthN 확인 중…
      </div>
    );
  }

  if (redirectOidc) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[var(--aura-chat-muted)]">
        IdP로 이동 중…
      </div>
    );
  }

  if (showLocalLogin) {
    return (
      <LoginForm
        defaultTenantId={settingsTenantId || undefined}
        notice={loginNotice ?? undefined}
        onSuccess={(s) => {
          setLoginNotice(null);
          setSession(s);
        }}
      />
    );
  }

  return (
    <>
      <ChatShell
        title={
          view === 'chat'
            ? (currentAgent ? agentDisplayName(currentAgent) : agentName) || 'Aura'
            : undefined
        }
        agentMenu={
          view === 'chat' && currentAgent
            ? {
                favorite: favorites.has(currentAgent.id),
                onToggleFavorite: () => onToggleFavorite(currentAgent.id),
                onOpenSettings: () => setSettingsAgent(currentAgent),
              }
            : undefined
        }
        displayName={me?.displayName || principalId}
        groups={myGroups}
        onNewChat={view === 'chat' ? onNewChat : undefined}
        onOpenSettings={
          labMode ? () => setSettingsOpen(true) : undefined
        }
        onManageSecrets={principalId ? () => setSecretsOpen(true) : undefined}
        onChangePassword={
          !labMode && authMode?.mode === 'local' && session
            ? () => setPasswordOpen(true)
            : undefined
        }
        onLogout={() =>
          logoutChat({
            authPath: authMode
              ? logoutPathForMode(authMode)
              : '/chat/',
          })
        }
        onRenameDisplayName={(name) => {
          void patchMeDisplayName({
            tenantId,
            principalId,
            adminBearer,
            displayName: name,
          }).then((p) => {
            if (p) setMe(p);
          });
        }}
        onLogoClick={goGallery}
        sidebarSearch={sidebarSearch}
        onSidebarSearchChange={setSidebarSearch}
        history={history}
        agentLabel={agentLabel}
        agentIcon={agentIconOf}
        onSelectHistory={(item) => {
          void (async () => {
            setAgentName(item.agentName);
            setAgentVersion(activeAgentVersion(agents, item.agentName, item.agentVersion));
            setSessionId(item.sessionId);
            setFreshSessionId(null);
            setView('chat');
            const h = await hydrateChatHistory({
              tenantId,
              principalId,
              adminBearer,
              sessionId: item.sessionId,
            });
            if (h && h.messages.length > 0) {
              setMessages(
                h.messages.map((m) => ({
                  id: newId(),
                  role: m.role,
                  content: restoredContent(m.text, m.parts),
                  restored: true,
                  ...(m.role === 'assistant' && m.createdAt != null
                    ? { createdAt: m.createdAt }
                    : {}),
                })),
              );
              return;
            }
            // Sessions stored before verbatim messages existed: summary fallback.
            const turns = h?.recentTurns ?? [];
            const summary = h?.summary || item.summary;
            setMessages(
              summary
                ? [
                    {
                      id: newId(),
                      role: 'assistant',
                      content: [
                        {
                          type: 'text',
                          text: summaryRestoreText(summary, turns),
                        },
                      ],
                    },
                  ]
                : [],
            );
          })();
        }}
        onRenameHistory={(sessionId, title) => {
          void renameChatHistory({
            tenantId,
            principalId,
            adminBearer,
            sessionId,
            title,
          }).then((ok) => {
            if (ok) {
              setHistory((rows) =>
                rows.map((r) =>
                  r.sessionId === sessionId ? { ...r, title } : r,
                ),
              );
            }
          });
        }}
        onResummarizeHistory={(sessionId) => {
          void resummarizeChatHistory({
            tenantId,
            principalId,
            adminBearer,
            sessionId,
          }).then((out) => {
            if (out.ok) {
              setHistory((rows) =>
                rows.map((r) =>
                  r.sessionId === sessionId
                    ? { ...r, title: out.title, summary: out.summary }
                    : r,
                ),
              );
            } else {
              setError(
                out.error === 'no_transcript'
                  ? '이 대화는 원문이 저장되기 전 대화라 제목을 다시 만들 수 없습니다.'
                  : '제목을 다시 만들지 못했습니다. 잠시 후 다시 시도하세요.',
              );
            }
          });
        }}
        onHideHistory={(sessionId) => {
          void hideChatHistory({
            tenantId,
            principalId,
            adminBearer,
            sessionId,
          }).then((ok) => {
            if (ok) {
              setHistory((rows) => rows.filter((r) => r.sessionId !== sessionId));
            }
          });
        }}
      >
        {view === 'gallery' ? (
          <Gallery
            agents={agents}
            loaded={agentsLoaded}
            search={sidebarSearch}
            principalId={principalId}
            favorites={favorites}
            onToggleFavorite={onToggleFavorite}
            onSelect={(a) => void onSelectCard(a)}
            onCreate={() => {
              selectSeqRef.current++;
              setCreateOpen(true);
            }}
            heroInput={heroInput}
            onHeroInputChange={setHeroInput}
            onHeroSend={onHeroSend}
            heroAttachmentNames={attachments.map((a) => a.name)}
            heroAttachNote={attachNote}
            onHeroAttachFiles={(files) => void onAttachFiles(files)}
            onHeroRemoveAttachment={onRemoveAttachment}
            onHeroClearAttachments={onClearAttachments}
          />
        ) : (
          <DragOverlay
            enabled={hasAgent && !busy}
            onDropFiles={(files) => void onAttachFiles(files)}
            className="flex h-full w-full flex-col overflow-hidden rounded-xl bg-[var(--aura-chat-bg)]"
          >
            {attachNote ? (
              <p className="mx-auto w-full max-w-3xl px-2 pt-2 text-xs text-[var(--aura-chat-muted)]">
                {attachNote}
              </p>
            ) : null}
            {hasAgent && missingInputs.length > 0 ? (
              <div
                id="pre-chat-inputs"
                className="mx-auto mt-2 w-full max-w-3xl rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-950"
              >
                <p className="font-medium">
                  이 에이전트를 쓰려면 값이 더 필요해요:{' '}
                  {missingInputs.map((m) => `${m.server} · ${m.label}`).join(', ')}
                </p>
                {[...new Map(missingInputs.filter((m) => m.source_id).map((m) => [m.source_id, m])).values()].map((m) => (
                  <McpInputsPanel
                    key={m.source_id}
                    tenantId={tenantId}
                    principalId={principalId}
                    adminBearer={adminBearer}
                    server={m.server}
                    sourceId={m.source_id as string}
                    onlyNeeded
                    onChanged={() => void refreshMissingInputs()}
                  />
                ))}
              </div>
            ) : null}
            <div className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <MessageThread
                  messages={messages}
                  busy={busy}
                  emptyHint={emptyChatHint(hasAgent)}
                  emptyContent={
                    starterShown ? (
                      <ChatStarterView
                        starter={starter.starter}
                        onPick={(question) => {
                          setInput(question);
                          composerRef.current?.focus();
                        }}
                      />
                    ) : undefined
                  }
                  feedbackByMessage={feedbackByMessage}
                  onFeedback={(messageId, rating) => {
                    const previous = feedbackByMessage.get(messageId) ?? null;
                    setFeedbackByMessage((prev) => {
                      const next = new Map(prev);
                      if (rating == null) next.delete(messageId);
                      else next.set(messageId, rating);
                      return next;
                    });
                    void toggleFeedback({
                      tenantId,
                      principalId,
                      adminBearer,
                      sessionId,
                      messageId,
                      next: rating,
                      previous,
                      runId: activeRunId,
                      agentName,
                      agentVersion,
                    }).then((ok) => {
                      if (ok) return;
                      setFeedbackByMessage((prev) => {
                        const next = new Map(prev);
                        if (previous == null) next.delete(messageId);
                        else next.set(messageId, previous);
                        return next;
                      });
                    });
                  }}
                  onA2uiAction={onA2uiAction}
                  onHitlResume={onHitlResume}
                />
                <div className="mx-auto w-full max-w-3xl">
                  <AttachmentTray
                    names={attachments.map((a) => a.name)}
                    onRemove={onRemoveAttachment}
                    onClear={onClearAttachments}
                    className="px-1 pb-3"
                  />
                  <Composer
                    inputRef={composerRef}
                    value={input}
                    busy={busy}
                    disabled={!hasAgent}
                    attachEnabled
                    hasAttachments={attachments.length > 0}
                    onAttachFiles={(files) => void onAttachFiles(files)}
                    onChange={setInput}
                    onSend={() => void onSend()}
                    onStop={onStop}
                    reasoningOptions={reasoningOptions}
                    reasoning={reasoning}
                    onReasoningChange={setReasoning}
                  />
                </div>
              </div>
              <StatePanel state={agentState} className="hidden w-64 md:block" />
            </div>
          </DragOverlay>
        )}
      </ChatShell>

      {error ? (
        <ErrorToast message={error} onClose={() => setError(null)} />
      ) : null}

      {sessionExpired ? (
        <SessionExpiredDialog
          onRelogin={relogin}
          onClose={() => setSessionExpired(false)}
        />
      ) : null}

      <CreateAgentModal
        open={createOpen}
        tenantId={tenantId}
        principalId={principalId}
        adminBearer={adminBearer}
        gatewayToken={gatewayToken}
        draft={resumeDraft ?? undefined}
        onDelete={onDeleteAgent}
        onClose={(draftsChanged) => {
          setCreateOpen(false);
          setResumeDraft(null);
          if (draftsChanged) void refreshAgents();
        }}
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
      <CreateAgentModal
        open={settingsAgent != null}
        tenantId={tenantId}
        principalId={principalId}
        adminBearer={adminBearer}
        gatewayToken={gatewayToken}
        agent={settingsAgent ?? undefined}
        favorite={settingsAgent ? favorites.has(settingsAgent.id) : false}
        onToggleFavorite={
          settingsAgent ? () => onToggleFavorite(settingsAgent.id) : undefined
        }
        onSaveVisibility={onSaveAgentVisibility}
        onSaveIcon={onSaveAgentIcon}
        onReplaced={onAgentReplaced}
        onDelete={onDeleteAgent}
        onClose={() => setSettingsAgent(null)}
      />
      {labMode ? (
        <SettingsDrawer
          open={settingsOpen}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
      {principalId ? (
        <Drawer open={secretsOpen} title="시크릿 관리" onClose={() => setSecretsOpen(false)}>
          {secretsOpen ? (
            <MySecretsPanel tenantId={tenantId} principalId={principalId} adminBearer={adminBearer} />
          ) : null}
        </Drawer>
      ) : null}
      {session && authMode?.mode === 'local' ? (
        <Drawer
          open={passwordOpen}
          title="비밀번호 변경"
          onClose={() => setPasswordOpen(false)}
        >
          <ChangePasswordForm token={session.token} />
        </Drawer>
      ) : null}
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
