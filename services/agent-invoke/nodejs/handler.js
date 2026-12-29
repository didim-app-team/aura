'use strict';

/**
 * Fission MQT handler — aura.tasks.agent.invoke (ARCHITECTURE §1 #10·#13 · §3.2 · §3.5 · §7).
 * Zero Direct Write: no memory_* PG. Stream frames → aura.stream.<run_id> (Core, lossy).
 * Done 정본 → HTTP 200 body → MQT respTopic aura.events.agent.invoke.done.
 *
 * Quota: injectable rateLimiter.tryAcquire / ensureAdmitted (§2.2 bypass defense).
 * M3.5: runTurn defaults to createAgent; checkpoints via checkpoints.js (not memory_*).
 */

const { createAgentRunTurn, historyMessages } = require('./run-turn-create-agent');
const { mcpCallFailure, mcpReply, toolCallFrames } = require('./tool-frames');
const { MCP_TIMEOUT_MS } = require('./nats-deps');
const { logRunError, runErrorCode } = require('./run-errors');
const { createCheckpointStore } = require('./checkpoints');
const { createTranscriptCollector } = require('./transcript-parts');
const { SOURCES_EVENT, isIssuedSources } = require('./answer-sources');
const { resolveAgentRunTurn } = require('./bundle-turn');
const { isA2aEntrypoint, a2aRunTurn } = require('./a2a-client');
const { RunControl, pumpControl } = require('./run-control');
const { createToolGate } = require('./tool-gate');
const { turnTime } = require('./turn-time');
const fs = require('fs');
const path = require('path');

/** functionTimeout of aura-agent-invoke, less what the run needs to say how it ended. */
const TOOL_DEADLINE_MS = 115000;
const MIN_TOOL_MS = 1000;
const SHORT_TERM_ITEM_CAP = 4;
/** Cluster default when Function CRD has no env (parity with NATS_URL default). */
const DEFAULT_LLM_GATEWAY_URL =
  'http://aura-llm-gateway.aura.svc.cluster.local:8080';

/** deps/env only — cluster default is applied in the Fission entry (not invokeOnce). */
function resolveLlmGatewayBaseUrl(deps) {
  const d = deps || {};
  if (Object.prototype.hasOwnProperty.call(d, 'llmGatewayBaseUrl')) {
    return d.llmGatewayBaseUrl;
  }
  const fromEnv = process.env.AURA_LLM_GATEWAY_URL;
  if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();
  return undefined;
}

/** Production injects shared KV limiter; local Package stub skips quota. */
const noopRateLimiterStub = {
  ensureAdmitted: async () => ({ ok: true }),
};

/**
 * @param {object} task
 * @param {object} deps
 */
async function ensureInvokeAdmitted(task, deps) {
  const rl = (deps && deps.rateLimiter) || noopRateLimiterStub;
  const admit =
    typeof rl.ensureAdmitted === 'function'
      ? rl.ensureAdmitted.bind(rl)
      : typeof rl.tryAcquire === 'function'
        ? rl.tryAcquire.bind(rl)
        : null;
  if (!admit) return { ok: true };
  return admit(task.principal.tenant_id, task.run_id);
}
const TOKEN_BUDGET = {
  short_term: 512,
  episodic: 768,
  long_term_semantic: 768,
};

const STREAM_FRAME_TYPES = Object.freeze([
  'run.started',
  'token',
  'tool.started',
  'tool.finished',
  'error',
  'run.completed',
]);

function parseBody(req) {
  let raw = (req && req.body) != null ? req.body : '';
  if (Buffer.isBuffer(raw)) raw = raw.toString('utf8');
  if (typeof raw !== 'string') raw = JSON.stringify(raw);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function estimateTokens(text) {
  const s = typeof text === 'string' ? text : '';
  return Math.ceil(Buffer.byteLength(s, 'utf8') / 4);
}

function buildStreamSubject(runId) {
  return `aura.stream.${runId}`;
}

/**
 * @param {object} task
 * @returns {{ ok: true, task: object } | { ok: false, error: string }}
 */
function validateInvokeTask(task) {
  if (!task || typeof task !== 'object') return { ok: false, error: 'task_required' };
  if (!task.run_id || typeof task.run_id !== 'string') {
    return { ok: false, error: 'run_id_required' };
  }
  if (!task.agent || typeof task.agent !== 'string') {
    return { ok: false, error: 'agent_required' };
  }
  if (!task.version || typeof task.version !== 'string') {
    return { ok: false, error: 'version_required' };
  }
  const principal = task.principal;
  if (!principal || typeof principal !== 'object') {
    return { ok: false, error: 'principal_required' };
  }
  if (!principal.id || typeof principal.id !== 'string') {
    return { ok: false, error: 'principal_id_required' };
  }
  if (!principal.tenant_id || typeof principal.tenant_id !== 'string') {
    return { ok: false, error: 'principal_tenant_id_required' };
  }
  // Identifiers only — reject accidental bundle/config dumps (§1 #11).
  // AG-UI RunAgentInput fields (messages/tools/context/state/forwardedProps) are allowed.
  if (
    task.bundle ||
    task.bundle_uri ||
    task.cfg ||
    task.config ||
    task.secrets ||
    task.system_prompt ||
    task.sub_agents
  ) {
    return { ok: false, error: 'identifiers_only' };
  }
  return { ok: true, task };
}

/**
 * Pack recall items[] into inject slots (agent-inject-contract). No spill across slots.
 * @param {Array<object>} items
 */
function packRecallItems(items) {
  const list = Array.isArray(items) ? items : [];
  const short_term = [];
  const episodic = [];
  const long_term_semantic = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const mt = item.memory_type;
    const content = typeof item.content === 'string' ? item.content : '';
    if (!content) continue;
    if (mt === 'short_term') {
      if (short_term.length < SHORT_TERM_ITEM_CAP) short_term.push(item);
    } else if (mt === 'episodic') {
      episodic.push(item);
    } else if (mt === 'long_term' || mt === 'semantic') {
      long_term_semantic.push(item);
    }
  }

  function trimByBudget(arr, budget) {
    const out = [];
    let used = 0;
    for (const it of arr) {
      const t = estimateTokens(it.content);
      if (used + t > budget) break;
      out.push(it);
      used += t;
    }
    return out;
  }

  return {
    short_term: trimByBudget(short_term, TOKEN_BUDGET.short_term),
    episodic: trimByBudget(episodic, TOKEN_BUDGET.episodic),
    long_term_semantic: trimByBudget(
      long_term_semantic,
      TOKEN_BUDGET.long_term_semantic,
    ),
  };
}

function packedContextText(packed) {
  const parts = [];
  for (const it of packed.short_term) parts.push(it.content);
  for (const it of packed.episodic) parts.push(it.content);
  for (const it of packed.long_term_semantic) parts.push(it.content);
  return parts.join('\n');
}

/**
 * Split packed recall into the current conversation vs other conversations (agent-inject-contract).
 * An item belongs to this conversation when its session_id is the current session; short_term
 * without session_id is session-scoped by recall, so it counts too. Everything else = notes.
 * @returns {{ conversation: string, notes: string }}
 */
function splitMemory(packed, sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId : '';
  const conversation = [];
  const notes = [];
  for (const slot of ['short_term', 'episodic', 'long_term_semantic']) {
    for (const it of (packed && packed[slot]) || []) {
      const own = it.session_id ? sid !== '' && it.session_id === sid : slot === 'short_term';
      (own ? conversation : notes).push(it.content);
    }
  }
  return { conversation: conversation.join('\n'), notes: notes.join('\n') };
}

async function noopPublish() {}

/**
 * Deterministic turn stub (no live LLM). Emits tokens; optional tool from input.tool.
 */
async function defaultRunTurn(ctx) {
  const inputText =
    ctx.input && typeof ctx.input.text === 'string' ? ctx.input.text : '';
  const reply = ctx.memoryText
    ? `ack:${inputText || 'ok'}|mem:${ctx.memoryText.slice(0, 64)}`
    : `ack:${inputText || 'ok'}`;

  if (ctx.stream && ctx.publishStream) {
    // Slim incremental tokens (ARCHITECTURE §3.5).
    const chunk = reply.length > 24 ? reply.slice(0, 24) : reply;
    await ctx.publishStream(ctx.run_id, { type: 'token', text: chunk });
    if (reply.length > 24) {
      await ctx.publishStream(ctx.run_id, { type: 'token', text: reply.slice(24) });
    }
  }

  let toolResult = null;
  const toolReq = ctx.input && ctx.input.tool;
  if (toolReq && ctx.mcpTool) {
    const server = toolReq.server || 'default';
    const tool = toolReq.name || toolReq.tool;
    const args = toolReq.arguments || {};
    const { started, finished } = toolCallFrames(tool, server, args);
    if (ctx.stream && ctx.publishStream) {
      await ctx.publishStream(ctx.run_id, started);
    }
    toolResult = await ctx.mcpTool({
      server,
      version: toolReq.version || '1.0.0',
      tool,
      arguments: args,
      principal: ctx.principal,
    });
    if (ctx.stream && ctx.publishStream) {
      await ctx.publishStream(ctx.run_id, finished(toolResult));
    }
  }

  return { text: reply, toolResult };
}

/** services/otel/trace.js (archive: next to handler.js). Missing → no spans. */
function requireOtelTrace() {
  const found = [path.join(__dirname, 'trace.js'), path.join(__dirname, '..', '..', 'otel', 'trace.js')].find((p) =>
    fs.existsSync(p),
  );
  return found ? require(found) : null;
}

const SPAN_KIND_SERVER = 2;
const SPAN_KIND_CLIENT = 3;

function runAttributes(task) {
  const a = {
    'aura.tenant_id': task.principal.tenant_id,
    'aura.run_id': task.run_id,
    'aura.agent.name': task.agent,
    'aura.agent.version': task.version,
  };
  if (typeof task.session_id === 'string' && task.session_id) {
    a['aura.session_id'] = task.session_id;
    a['session.id'] = task.session_id;
  }
  return a;
}

/** One TOOL span per MCP call; its traceparent rides the NATS request to mcp_invoke. */
async function tracedTool(d, task, req, call) {
  if (!d.tracer) return call(d.traceparent ? { traceparent: d.traceparent } : {});
  const span = d.tracer.startSpan(`tool ${req.tool || req.action || 'mcp'}`, {
    parent: d.traceparent,
    kind: SPAN_KIND_CLIENT,
    attributes: {
      ...runAttributes(task),
      'openinference.span.kind': 'TOOL',
      'aura.mcp.server': req.server,
      'aura.mcp.version': req.version,
      'aura.mcp.tool': req.tool,
    },
  });
  try {
    const out = await call({ traceparent: span.traceparent() });
    if (out && out.ok === false) span.setError(new Error(String(out.error || 'tool_failed')));
    else span.setOk();
    return out;
  } catch (err) {
    span.setError(err);
    throw err;
  } finally {
    span.end();
  }
}

/**
 * Agent span around one invocation (agent-observability-phoenix.md §2). LLM spans come from the
 * LLM Gateway only; the turn gets this span's traceparent for its Gateway calls.
 * @param {object} task
 * @param {object} deps
 */
async function invokeOnce(task, deps) {
  const d = deps || {};
  if (!d.tracer || !validateInvokeTask(task).ok) return runInvoke(task, d);
  const span = d.tracer.startSpan('agent.invoke', {
    parent: d.traceparent,
    kind: SPAN_KIND_SERVER,
    attributes: { ...runAttributes(task), 'openinference.span.kind': 'AGENT' },
  });
  try {
    const out = await runInvoke(task, { ...d, traceparent: span.traceparent() });
    span.setOk();
    return out;
  } catch (err) {
    span.setError(err);
    throw err;
  } finally {
    span.end();
    d.tracer.flush();
  }
}

/**
 * @param {object} task
 * @param {object} deps
 */
async function runInvoke(task, deps) {
  const startedAt = Date.now();
  const d = deps || {};
  const v = validateInvokeTask(task);
  if (!v.ok) {
    const err = new Error(v.error);
    err.status = 400;
    throw err;
  }

  const stream = task.stream !== false;
  const basePublishStream = d.publishStream || noopPublish;
  // Chat History parts: tap the AG-UI events this handler publishes (outside any bundle).
  const transcript = createTranscriptCollector();
  const rawPublishStream = async (runId, event) => {
    transcript.consume(event);
    return basePublishStream(runId, event);
  };
  const streamSeen = { token: 0, toolStarted: 0 };
  const { createAgUiPublisher } = require('./ag-ui-emit');
  const agUi = createAgUiPublisher(rawPublishStream, {
    runId: task.run_id,
    sessionId: task.session_id,
    agent: task.agent,
    version: task.version,
  });
  const publishStream = async (runId, frame) => {
    const t = frame && frame.type;
    // Only the runtime vouches for sources: a bundle cannot send its own.
    if (t === 'CUSTOM' && frame.name === SOURCES_EVENT && !isIssuedSources(frame.value)) return null;
    if (t === 'token' || t === 'TEXT_MESSAGE_CONTENT') streamSeen.token += 1;
    if (t === 'tool.started' || t === 'TOOL_CALL_START') streamSeen.toolStarted += 1;
    return agUi.publish(runId, frame);
  };
  const resolve = d.resolve;
  const recall = d.recall;
  const mcpTool = d.mcpTool;
  const runTurn = d.runTurn || createAgentRunTurn;
  const checkpoints = d.checkpoints || null;

  if (typeof resolve !== 'function') {
    const err = new Error('resolve_rpc_required');
    err.status = 500;
    throw err;
  }
  if (typeof recall !== 'function') {
    const err = new Error('recall_rpc_required');
    err.status = 500;
    throw err;
  }

  const tenantId = task.principal.tenant_id;

  const admission = await ensureInvokeAdmitted(task, d);
  if (!admission.ok) {
    const err = new Error(admission.error || 'quota_denied');
    err.status = admission.status || 429;
    err.poison = true;
    if (admission.retry_after_ms != null) {
      err.retry_after_ms = admission.retry_after_ms;
    }
    if (stream) {
      await publishStream(task.run_id, {
        type: 'error',
        message: err.message,
        poison: true,
      });
    }
    throw err;
  }

  const resolved = await resolve({
    tenant_id: tenantId,
    kind: 'agent',
    name: task.agent,
    version: task.version,
    principal: task.principal,
  });
  if (resolved && resolved.secrets && typeof resolved.secrets === 'object') {
    const err = new Error('secrets_plaintext_forbidden');
    err.status = 500;
    throw err;
  }
  // func-env: resolve.runtime is authoritative; stamp must match when present (M3.6).
  const authRuntime =
    resolved && typeof resolved.runtime === 'string' && resolved.runtime
      ? resolved.runtime
      : 'nodejs';
  if (task.runtime != null && task.runtime !== authRuntime) {
    const err = new Error('runtime_mismatch');
    err.status = 400;
    throw err;
  }
  if (authRuntime !== 'nodejs') {
    const err = new Error('wrong_runtime_for_nodejs_function');
    err.status = 400;
    throw err;
  }

  const source = (resolved && resolved.source) || {};
  const selectedTurn = isA2aEntrypoint(source.entrypoint)
    ? a2aRunTurn
    : await resolveAgentRunTurn(resolved, d, tenantId);
  const turnFn = selectedTurn || runTurn;

  let runControl = d.runControl || null;
  let controlAbort = null;
  let controlPump = null;
  if (stream && !runControl && typeof d.subscribeControl === 'function') {
    runControl = new RunControl();
    controlAbort = new AbortController();
    const subCtrl = d.subscribeControl;
    controlPump = pumpControl({
      runId: task.run_id,
      subscribe: async function* (_subject, opts) {
        yield* subCtrl(task.run_id, opts);
      },
      control: runControl,
      signal: controlAbort.signal,
    }).catch(() => {});
  }

  const stopControl = async () => {
    if (controlAbort) controlAbort.abort();
    if (controlPump) {
      try {
        await controlPump;
      } catch (_) {
        /* ignore */
      }
    }
  };

  try {
    if (stream) {
      await publishStream(task.run_id, {
        type: 'run.started',
        run_id: task.run_id,
        session_id: task.session_id || null,
        agent: task.agent,
        version: task.version,
      });
    }

    if (runControl && runControl.cancelled) {
      if (stream) {
        await publishStream(task.run_id, {
          type: 'error',
          message: 'cancelled',
          code: 'cancelled',
        });
      }
      const err = new Error('cancelled');
      err.code = 'cancelled';
      err.status = 499;
      throw err;
    }

    const recallRes = await recall({
      tenant_id: tenantId,
      session_id: task.session_id,
      query: (task.input && task.input.text) || '',
      principal: task.principal,
    });
    const recallItems =
      (recallRes && Array.isArray(recallRes.items) && recallRes.items) ||
      (recallRes &&
        recallRes.payload &&
        Array.isArray(recallRes.payload.items) &&
        recallRes.payload.items) ||
      [];
    const packed = packRecallItems(recallItems);
    const memoryText = packedContextText(packed);
    const memory = splitMemory(packed, task.session_id);
    // Inject evidence on stream (lab E2E) — non-text frame: Gateway passes it as RAW and the
    // Chat UI does not render it (a 'token' frame would prefix the answer bubble with mem:…).
    if (stream && memoryText) {
      await publishStream(task.run_id, {
        type: 'memory.injected',
        text: `mem:${memoryText.slice(0, 64)}`,
      });
    }

    let resumeState = null;
    if (checkpoints && typeof checkpoints.loadLatest === 'function' && task.resume) {
      resumeState = await checkpoints.loadLatest(tenantId, task.run_id);
    }

    let checkpointSeq = resumeState && resumeState.seq != null ? Number(resumeState.seq) : 0;
    let checkpointParent = (resumeState && resumeState.id) || null;
    const writeCheckpoint = async (kind, state) => {
      if (!checkpoints || typeof checkpoints.write !== 'function') return;
      checkpointSeq += 1;
      const row = await checkpoints.write({
        tenant_id: tenantId,
        run_id: task.run_id,
        session_id: task.session_id || '',
        principal_id: task.principal.id,
        seq: checkpointSeq,
        parent_id: checkpointParent,
        kind,
        state,
        content_ref: null,
      });
      if (row && row.id) checkpointParent = row.id;
    };

    const gate = createToolGate({
      enforce: d.hitlEnforce,
      task,
      cfgTools: resolved && resolved.cfg && resolved.cfg.tools,
      stream,
      runControl,
      publishStream,
      publishEvent: d.publishEvent,
      saveInterrupt: (state) => writeCheckpoint('interrupt', state),
      startedAt,
    });

    // Inject principal + resolve MCP runtime so task-bridge routes nodejs/python correctly.
    // The same resolve response carries the approval policy (hitl-approval.md §4.1).
    const mcpToolBound =
      typeof mcpTool === 'function'
        ? async (req) => {
            if (runControl) runControl.raiseIfCancelled();
            const { _gate: info, ...r } = req || {};
            if (!r.principal || gate.enforce === 'on') r.principal = task.principal;
            // Judge the version that will really run: mcp_invoke's own default.
            if (!r.version && gate.enforce !== 'off') r.version = '1.0.0';
            let rs = null;
            if (r.server && (!r.runtime || gate.enforce !== 'off')) {
              try {
                rs = await resolve({
                  tenant_id: tenantId,
                  kind: 'mcp',
                  name: r.server,
                  version: r.version || '1',
                  principal: task.principal,
                });
                if (rs && typeof rs.runtime === 'string' && rs.runtime) {
                  r.runtime = rs.runtime;
                }
              } catch (_) {
                /* keep default runtime · the gate refuses when it is on */
              }
            }
            return gate.run(r, info || {}, rs, async (x) => {
              // Looking up the tool and asking for approval take time: look again right before it runs.
              if (runControl) runControl.raiseIfCancelled();
              const left = startedAt + TOOL_DEADLINE_MS - Date.now();
              if (left < MIN_TOOL_MS) return { ok: false, error: 'run_time_exceeded' };
              const timeoutMs = Math.min(MCP_TIMEOUT_MS, left);
              try {
                // Unwrap the mcp-invoke envelope once for list expansion, tool results and frames.
                return mcpReply(await tracedTool(d, task, x, (meta) => mcpTool(x, { ...meta, timeoutMs })));
              } catch (err) {
                if (runControl) runControl.raiseIfCancelled();
                console.warn(`agent-invoke: ${x.server} ${x.tool || x.action}: ${String((err && err.message) || err)}`);
                return mcpCallFailure(err);
              }
            });
          }
        : mcpTool;

    let a2aPrior = null;
    if (
      isA2aEntrypoint(source.entrypoint) &&
      checkpoints &&
      typeof checkpoints.loadLatestA2aBySession === 'function' &&
      task.session_id
    ) {
      try {
        a2aPrior = await checkpoints.loadLatestA2aBySession(
          tenantId,
          task.session_id,
          task.agent,
          task.principal && task.principal.id,
        );
      } catch (_) {
        a2aPrior = null;
      }
    }

    let turnOut;
    try {
      if (runControl) runControl.raiseIfCancelled();
      turnOut = await turnFn({
        run_id: task.run_id,
        agent: task.agent,
        version: task.version,
        session_id: task.session_id,
        input: task.input || {},
        principal: task.principal,
        cfg: (resolved && resolved.cfg) || {},
        secrets_ref: (resolved && resolved.secrets_ref) || null,
        secret_refs: (resolved && resolved.secret_refs) || null,
        resolveSecrets: d.resolveSecrets,
        a2aPrior,
        source,
        resolve,
        depth: 1,
        agentStack: [],
        packed,
        memoryText,
        memory,
        ...turnTime(task),
        history: historyMessages(
          (Array.isArray(task.messages) && task.messages) ||
            (task.input && Array.isArray(task.input.messages) && task.input.messages) ||
            [],
          task.input && typeof task.input.text === 'string' ? task.input.text : '',
        ),
        stream,
        publishStream,
        mcpTool: mcpToolBound,
        resumeState,
        llmGatewayBaseUrl: resolveLlmGatewayBaseUrl(d),
        traceparent: d.traceparent || null,
        capture_content: !!(resolved && resolved.capture_content === true),
        llmTransport: d.llmTransport,
        createAgent: d.createAgent,
        chatModel: d.chatModel,
        runControl,
        a2aFetch: d.a2aFetch,
      });
      if (runControl) runControl.raiseIfCancelled();
    } catch (err) {
      // Whatever the abort surfaced as, the reason is the cancel.
      const turnErr =
        runControl && runControl.cancelled
          ? Object.assign(new Error('cancelled'), { code: 'cancelled', status: 499 })
          : err;
      const code = runErrorCode(turnErr);
      if (code !== 'cancelled') logRunError(task.run_id, turnErr);
      if (stream) {
        // The answer to the bridge still carries the reason when this cannot be sent.
        await publishStream(task.run_id, { type: 'error', message: code, code }).catch((e) =>
          console.error(`agent-invoke: run ${task.run_id}: error frame not sent: ${e.message}`));
      }
      throw turnErr;
    }

    await writeCheckpoint('final', {
      output_text: (turnOut && turnOut.text) || '',
      agent: task.agent,
      version: task.version,
      ...(turnOut && turnOut.a2a ? { a2a: turnOut.a2a } : {}),
    });

    // Bundle scaffolds that return toolResult/text without streaming still need SSE frames.
    // Skip republish when the turn already emitted the same frame types (avoid chat-ui concat).
    if (stream && turnOut && turnOut.toolResult != null && streamSeen.toolStarted === 0) {
      const tr = turnOut.toolResult;
      const toolName =
        (task.input && task.input.tool && (task.input.tool.name || task.input.tool.tool)) ||
        (tr && tr.tool) ||
        'tool';
      const server =
        (task.input && task.input.tool && task.input.tool.server) ||
        (tr && tr.server) ||
        null;
      await publishStream(task.run_id, {
        type: 'tool.started',
        tool: toolName,
        server,
      });
      await publishStream(task.run_id, {
        type: 'tool.finished',
        tool: toolName,
        server,
        ok: !(tr && tr.ok === false),
      });
    }
    if (stream && turnOut && turnOut.text && streamSeen.token === 0) {
      await publishStream(task.run_id, { type: 'token', text: turnOut.text });
    }

    if (stream) {
      await publishStream(task.run_id, { type: 'run.completed' });
    }

    const capturePublish = d.publishCapture;
    const evalTurn = task.principal && task.principal.id === 'aura-eval';
    const ephemeralTurn = source && source.ephemeral === true;
    if (!evalTurn && !ephemeralTurn && typeof capturePublish === 'function') {
      const text =
        (task.input && typeof task.input.text === 'string' && task.input.text) ||
        (turnOut && turnOut.text) ||
        '';
      const messages =
        (task.input && Array.isArray(task.input.messages) && task.input.messages) ||
        undefined;
      const recent_turns = [];
      if (text) {
        recent_turns.push({ role: 'user', content: text });
      }
      const parts = transcript.snapshot();
      const answer = (turnOut && typeof turnOut.text === 'string' && turnOut.text) || '';
      if (answer || parts.length) {
        recent_turns.push({
          role: 'assistant',
          content: answer,
          ...(parts.length ? { parts } : {}),
        });
      }
      if (text || (messages && messages.length) || recent_turns.length) {
        const turnId = `turn:${task.run_id}`;
        await capturePublish({
          id: `capture:${task.run_id}`,
          type: 'memory.capture',
          tenant_id: tenantId,
          payload: {
            session_id: task.session_id || null,
            // recall scopes episodic/long_term/semantic by principal across sessions
            principal_id: (task.principal && task.principal.id) || undefined,
            // Chat History catalog resumes this agent/version (memory_chat_sessions)
            agent_name: task.agent || undefined,
            agent_version: task.version || undefined,
            turn_id: turnId,
            text: text || undefined,
            recent_turns: recent_turns.length ? recent_turns : undefined,
            messages,
          },
        });
      }
    }

    return {
      id: task.run_id,
      type: 'agent.invoke.done',
      tenant_id: tenantId,
      occurred_at: new Date().toISOString(),
      payload: {
        run_id: task.run_id,
        session_id: task.session_id || null,
        agent: task.agent,
        version: task.version,
        stream,
        output: {
          text: (turnOut && turnOut.text) || '',
        },
      },
      content_ref: null,
    };
  } finally {
    await stopControl();
  }
}

/** One tracer per pod, publishing over the pod's NATS connection. */
function agentTracer(n) {
  global.__auraAgentSpans = n; // the connection of this call: an older one may have been closed
  if (!global.__auraAgentTracer && typeof n.publishSpans === 'function') {
    const otel = requireOtelTrace();
    if (otel) {
      global.__auraAgentTracer = otel.createTracer({
        service: 'aura-agent-invoke',
        publish: (...args) => global.__auraAgentSpans.publishSpans(...args),
      });
    }
  }
  return global.__auraAgentTracer || null;
}

module.exports = async function (context) {
  let task;
  try {
    task = parseBody(context && context.request);
  } catch (err) {
    return {
      status: 400,
      body: JSON.stringify({
        error: 'invalid_json',
        detail: String(err && err.message),
        type: 'agent.invoke.error',
      }),
    };
  }

  const early = validateInvokeTask(task);
  if (!early.ok) {
    return {
      status: 400,
      body: JSON.stringify({
        error: early.error,
        type: 'agent.invoke.error',
      }),
    };
  }

  const deps = {
    resolve: context && context.resolve,
    recall: context && context.recall,
    mcpTool: context && context.mcpTool,
    publishStream: context && context.publishStream,
    runTurn: context && context.runTurn,
    rateLimiter: context && context.rateLimiter,
    checkpoints: context && context.checkpoints,
    llmGatewayBaseUrl: Object.prototype.hasOwnProperty.call(context || {}, 'llmGatewayBaseUrl')
      ? context.llmGatewayBaseUrl
      : process.env.AURA_LLM_GATEWAY_URL || DEFAULT_LLM_GATEWAY_URL,
    llmTransport: context && context.llmTransport,
    createAgent: context && context.createAgent,
    chatModel: context && context.chatModel,
    publishCapture: context && context.publishCapture,
    publishEvent: context && context.publishEvent,
    tracer: context && context.tracer,
    traceparent: (() => {
      const h = context && context.request && context.request.headers;
      if (!h) return null;
      const tp = h['x-aura-traceparent'] || h.traceparent;
      return typeof tp === 'string' ? tp : null;
    })(),
  };

  // Live NATS (Function CRD has no env field; default lab URL).
  // Await connect eagerly so missing `nats` package falls into catch → stubs
  // (lazy wrap used to throw mid-turn as 500 "Cannot find module 'nats'").
  {
    const natsUrl =
      process.env.NATS_URL || 'nats://nats.aura.svc.cluster.local:4222';
    try {
      const { sharedNatsDeps, createCapturePublisher } = require('./nats-deps');
      const needRpc =
        !deps.resolve || !deps.mcpTool || !deps.publishStream || !deps.recall;
      if (needRpc) {
        const n = await sharedNatsDeps(natsUrl)();
        if (!deps.resolve) deps.resolve = (...args) => n.resolve(...args);
        if (!deps.recall) deps.recall = (...args) => n.recall(...args);
        if (!deps.mcpTool) deps.mcpTool = (...args) => n.mcpTool(...args);
        if (!deps.publishStream) {
          deps.publishStream = (...args) => n.publishStream(...args);
        }
        if (!deps.subscribeControl && typeof n.subscribeControl === 'function') {
          deps.subscribeControl = (...args) => n.subscribeControl(...args);
        }
        if (!deps.publishCapture) {
          deps.publishCapture = (...args) => n.publishCapture(...args);
        }
        if (!deps.publishEvent) deps.publishEvent = (...args) => n.publishEvent(...args);
        if (!deps.tracer) deps.tracer = agentTracer(n);
      } else if (!deps.publishCapture) {
        // Live Function: lazy JetStream capture. Offline tests inject publishCapture.
        deps.publishCapture = createCapturePublisher({ servers: natsUrl });
      }
    } catch (err) {
      // Stubs are for a package without `nats` only. With it, a stub would answer the user with nothing.
      if (err.code !== 'MODULE_NOT_FOUND' && err.message !== 'nats_tls_module_missing') {
        console.error(`agent-invoke: NATS unavailable: ${err.message}`);
        return { status: 503, body: JSON.stringify({ error: 'nats_unavailable', type: 'agent.invoke.error' }) };
      }
    }
  }
  if (!deps.publishCapture) {
    deps.publishCapture = async () => {};
  }

  if (!deps.checkpoints) {
    try {
      const { createPoolerQuery, createCheckpointStore, resolveCheckpointDsn } = require('./checkpoints');
      const dsn = resolveCheckpointDsn();
      if (dsn) {
        const q = createPoolerQuery({ connectionString: dsn });
        deps.checkpoints = createCheckpointStore({
          query: q.query.bind(q),
          withTransaction: q.withTransaction.bind(q),
        });
      }
    } catch (_) {
      /* optional until Pooler wired */
    }
  }

  // Default in-process stubs so Package literal can load without NATS (live RR = Non-goal).
  if (!deps.resolve) {
    deps.resolve = async (req) => ({
      type: 'control.resolve.done',
      cfg: {},
      secrets_ref: null,
      source: { name: req.name, version: req.version },
    });
  }
  if (!deps.recall) {
    deps.recall = async () => ({ items: [] });
  }
  if (!deps.mcpTool) {
    deps.mcpTool = async (req) => ({ ok: true, result: { tool: req.tool } });
  }
  if (!deps.publishStream) {
    deps.publishStream = noopPublish;
  }

  try {
    const out = await invokeOnce(task, deps);
    return { status: 200, body: JSON.stringify(out) };
  } catch (err) {
    const body = {
      error: err.message || 'invoke_failed',
      type: 'agent.invoke.error',
    };
    if (err.poison) body.poison = true;
    if (err.retry_after_ms != null) body.retry_after_ms = err.retry_after_ms;
    return {
      status: err.status || 500,
      body: JSON.stringify(body),
    };
  }
};

module.exports.validateInvokeTask = validateInvokeTask;
module.exports.packRecallItems = packRecallItems;
module.exports.splitMemory = splitMemory;
module.exports.estimateTokens = estimateTokens;
module.exports.buildStreamSubject = buildStreamSubject;
module.exports.resolveLlmGatewayBaseUrl = resolveLlmGatewayBaseUrl;
module.exports.DEFAULT_LLM_GATEWAY_URL = DEFAULT_LLM_GATEWAY_URL;
module.exports.invokeOnce = invokeOnce;
module.exports.ensureInvokeAdmitted = ensureInvokeAdmitted;
module.exports.noopRateLimiterStub = noopRateLimiterStub;
module.exports.STREAM_FRAME_TYPES = STREAM_FRAME_TYPES;
module.exports.defaultRunTurn = defaultRunTurn;
module.exports.createAgentRunTurn = createAgentRunTurn;
module.exports.createCheckpointStore = createCheckpointStore;
