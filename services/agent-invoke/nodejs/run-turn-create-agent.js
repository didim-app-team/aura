'use strict';

/**
 * runTurn implementation using LangChain.js createAgent (M3.5).
 * Injectable createAgent / chatModel for TDD without live provider.
 */

const { z } = require('zod');
const { createGatewayChatModel, assertFunctionLlmEgress } = require('./llm-gateway-model');
const { toolCallFrames, toolOutputForModel } = require('./tool-frames');
const { userContentWithAttachments } = require('./attachments');
const { isA2aEntrypoint, a2aRunTurn } = require('./a2a-client');
const { tightened } = require('./tool-gate');
const { dateTable, formatTurnTime } = require('./turn-time');
const { SOURCES_EVENT, SOURCES_PROMPT, createSourceCollector, stripHistoryMarkers } = require('./answer-sources');

/** Default attachment reader: object store, caller's tenant refs/ only (lazy — tests inject). */
function defaultReadRef(tenantId) {
  return async (uri) => {
    const { requireObjectStore } = require('./bundle-turn');
    return requireObjectStore('get-object.js').getRefObject(uri, { tenantId });
  };
}

async function tryLoadCreateAgent() {
  try {
    const mod = await import('langchain');
    if (typeof mod.createAgent === 'function') return mod.createAgent;
  } catch (_) {
    /* optional peer */
  }
  try {
    // eslint-disable-next-line import/no-unresolved
    const mod = require('langchain');
    if (typeof mod.createAgent === 'function') return mod.createAgent;
  } catch (_) {
    /* optional peer */
  }
  return null;
}

async function tryLoadTool() {
  try {
    const mod = await import('langchain');
    if (typeof mod.tool === 'function') return mod.tool;
  } catch (_) {
    /* optional peer */
  }
  try {
    // eslint-disable-next-line import/no-unresolved
    const mod = require('langchain');
    if (typeof mod.tool === 'function') return mod.tool;
  } catch (_) {
    /* optional peer */
  }
  return null;
}

const MAX_AGENT_DEPTH = 2;

function agentKey(name, version) {
  return `${name}@${version}`;
}

function withAgent(frame, agentName) {
  if (!agentName || !frame || typeof frame !== 'object') return frame;
  if (
    frame.type === 'token' ||
    frame.type === 'tool.started' ||
    frame.type === 'tool.finished'
  ) {
    return { ...frame, agent: agentName };
  }
  return frame;
}

function allowlistEntry(spec) {
  return (
    spec &&
    typeof spec.server === 'string' &&
    spec.server &&
    typeof spec.name === 'string' &&
    spec.name &&
    typeof spec.version === 'string' &&
    spec.version
  );
}

function bindMcpToolPlain(mcpTool, principal, publish, runId, stream, spec) {
  const tool = spec.name;
  const server = spec.server;
  const version = spec.version;
  const overlayId = typeof spec.overlay_id === 'string' && spec.overlay_id ? spec.overlay_id : null;
  return {
    _auraPlainMcp: true,
    name: tool,
    description:
      spec.description || `MCP ${server}@${version} ${tool}`,
    invoke: async (input) => {
      const callTool = (input && (input.tool || input.name)) || tool;
      const callServer = (input && input.server) || server;
      const callVersion = (input && input.version) || version;
      const callOverlayId = (input && input.overlay_id) || overlayId;
      const args =
        input && input.arguments && typeof input.arguments === 'object'
          ? input.arguments
          : input || {};
      const { started, finished } = toolCallFrames(callTool, callServer, args);
      if (stream && publish) {
        await publish(runId, started);
      }
      const out =
        typeof mcpTool === 'function'
          ? await mcpTool({
              action: 'call',
              server: callServer,
              version: callVersion,
              ...(callOverlayId ? { overlay_id: callOverlayId } : {}),
              tool: callTool,
              arguments: args,
              principal,
              _gate: { tool_call_id: started.tool_call_id },
            })
          : { ok: false, error: 'mcp_tool_required' };
      if (stream && publish) {
        await publish(runId, finished(out));
      }
      return out;
    },
  };
}

/** tools/list inputSchema usable as a LangChain tool schema (JSON Schema object). */
function jsonObjectSchema(s) {
  return s && typeof s === 'object' && !Array.isArray(s) && s.type === 'object' ? s : null;
}

function mcpToolSchema(spec) {
  // Server-level refs carry the MCP's own inputSchema (tools/list) — pass it to the model as-is.
  const listed = jsonObjectSchema(spec && spec.schema);
  if (listed) return listed;
  const name = spec && spec.name;
  if (name === 'weather') {
    return z.object({
      latitude: z.number().describe('Latitude'),
      longitude: z.number().describe('Longitude'),
      forecast_days: z.number().int().min(1).max(16).optional(),
      timezone: z.string().optional(),
    });
  }
  if (name === 'naver_search') {
    return z.object({
      query: z.string().describe('Search query'),
      display: z.number().int().min(1).max(100).optional(),
      start: z.number().int().min(1).optional(),
      sort: z.enum(['sim', 'date']).optional(),
    });
  }
  return z.object({}).passthrough();
}

function bindMcpToolLc(toolFn, mcpTool, principal, publish, runId, stream, spec, sources) {
  const toolName = spec.name;
  const server = spec.server;
  const version = spec.version;
  const overlayId = typeof spec.overlay_id === 'string' && spec.overlay_id ? spec.overlay_id : null;
  const description =
    spec.description || `MCP ${server}@${version} ${toolName}`;
  return toolFn(
    async (input) => {
      const args =
        input && typeof input === 'object' && !Array.isArray(input) ? input : {};
      const { started, finished } = toolCallFrames(toolName, server, args);
      if (stream && publish) {
        await publish(runId, started);
      }
      const out =
        typeof mcpTool === 'function'
          ? await mcpTool({
              action: 'call',
              server,
              version,
              ...(overlayId ? { overlay_id: overlayId } : {}),
              tool: toolName,
              arguments: args,
              principal,
              _gate: { tool_call_id: started.tool_call_id, schema: jsonObjectSchema(spec.schema) },
            })
          : { ok: false, error: 'mcp_tool_required' };
      if (stream && publish) {
        await publish(runId, finished(out));
      }
      // From the full result; only the model gets the numbers.
      const numbers = sources ? sources.record(toolName, out) : '';
      return toolOutputForModel(toolName, out) + numbers;
    },
    {
      name: toolName,
      description,
      schema: mcpToolSchema(spec),
      // Input that fails the schema never reaches the MCP (no tool frame); the model only gets
      // ToolNode's error message. Without the details it cannot tell what to fix and repeats
      // the same call until the recursion limit.
      verboseParsingErrors: true,
    },
  );
}

const PROMPT_TOOL_NAMES_MAX = 30;

/**
 * System prompt = cfg prompt + [Tools] awareness (when tools are bound) + memory (when recalled) + [Current time].
 * Memory comes in two parts (agent-inject-contract «주입 우선순위»):
 *  - notes from the user's other conversations — lowest priority, may be stale, never limit tools;
 *  - this conversation's earlier turns — only when no chat history is sent (history already has them).
 * The current conversation always wins over notes ("that file" means the one in this conversation).
 * @param {string|{conversation?: string, notes?: string}} memory — a plain string = notes (legacy)
 * @param {{ hasHistory?: boolean, unavailable?: string[], now?: string, timezone?: string }} [opts]
 *   unavailable = MCP servers without tools this turn · now/timezone = turnTime() (no `now` = no time block)
 */
function composeSystemPrompt(basePrompt, toolNames, memory, opts) {
  const parts = [basePrompt || 'You are an Aura agent.'];
  const names = (toolNames || []).filter((n) => typeof n === 'string' && n);
  if (names.length) {
    const shown = names.slice(0, PROMPT_TOOL_NAMES_MAX).join(', ');
    const more = names.length > PROMPT_TOOL_NAMES_MAX ? `, … (+${names.length - PROMPT_TOOL_NAMES_MAX})` : '';
    parts.push(
      `[Tools]\nYou are connected to these tools: ${shown}${more}.\n` +
        "Always use them to look up or change the user's data before answering. " +
        'Never answer that you have "no access" or "no permission" to something these tools cover. ' +
        'If a tool call fails, report its error as is.',
    );
  }
  const unavailable = (opts && opts.unavailable) || [];
  if (unavailable.length) {
    parts.push(
      `[Unavailable tools]\nThe tools of these servers could not be loaded for this answer: ${unavailable.join(', ')}.\n` +
        'You cannot use them now. If the request needs them, tell the user plainly that they are unavailable right now. ' +
        'Never guess or make up what they would have returned, and never say that such an action was done.',
    );
  }
  if (opts && opts.sources) parts.push(SOURCES_PROMPT);
  const m = memory && typeof memory === 'object' ? memory : { notes: memory };
  const notes = m.notes ? String(m.notes) : '';
  const conversation = m.conversation && !(opts && opts.hasHistory) ? String(m.conversation) : '';
  if (notes) {
    parts.push(
      "[Notes from other conversations]\nNotes from the user's other, earlier conversations. " +
        'They may be outdated or wrong and matter less than the current conversation. ' +
        'Use them only for lasting facts about the user and their preferences. ' +
        'If they conflict with the current conversation, follow the current conversation. ' +
        'Words like "that file" or "it" refer to the current conversation, not to these notes. ' +
        'Do not bring up topics from these notes unless the user asks. ' +
        'What you can do now is decided by the connected tools, not by these notes.\n' +
        notes,
    );
  }
  if (conversation) {
    parts.push(
      '[This conversation so far]\nEarlier turns of the current conversation (summarized). ' +
        'This is the context the user is talking about now.\n' +
        conversation,
    );
  }
  // Last: it changes every minute, so everything before it stays reusable for the provider's prefix cache.
  if (opts && opts.now) {
    parts.push(
      `[Current time]\n${formatTurnTime(opts.now, opts.timezone)}\n${dateTable(opts.now, opts.timezone)}\n` +
        'Use this for "today", "tomorrow", "this week" and the like, and give times to tools with this UTC offset, not Z. Never guess the date.',
    );
  }
  return parts.join('\n\n');
}

/** cfg.temperature as a finite number in [0, 2], else undefined (provider default). */
function cfgTemperature(cfg) {
  const t = cfg && cfg.temperature;
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0 || t > 2) return undefined;
  return t;
}

function serverOnlyEntry(spec) {
  return (
    spec &&
    typeof spec.server === 'string' &&
    spec.server &&
    typeof spec.version === 'string' &&
    spec.version &&
    (spec.name == null || spec.name === '')
  );
}

/**
 * cfg.tools may name a whole MCP server (`{server, version}` without `name`):
 * expand it to one entry per tool via aura.rpc.mcp.tool action=list.
 * A server whose list fails contributes no tools and is named in `unavailable` (the turn still runs).
 * @returns {Promise<{ allowlist: object[]|undefined, unavailable: string[] }>}
 */
async function expandServerTools(mcpTool, principal, allowlist) {
  if (!Array.isArray(allowlist) || !allowlist.some(serverOnlyEntry)) return { allowlist, unavailable: [] };
  const unavailable = [];
  // Side by side: one slow server must not use up the time of the others.
  const expanded = await Promise.all(allowlist.map(async (spec) => {
    if (!serverOnlyEntry(spec)) return [spec];
    let listed;
    const overlayId = typeof spec.overlay_id === 'string' && spec.overlay_id ? spec.overlay_id : null;
    try {
      listed = await mcpTool({
        action: 'list',
        server: spec.server,
        version: spec.version,
        ...(overlayId ? { overlay_id: overlayId } : {}),
        principal,
      });
    } catch (err) {
      if (err && err.code === 'cancelled') throw err;
      listed = null;
    }
    if (!listed || listed.ok === false || !Array.isArray(listed.tools)) {
      console.warn(`agent-invoke: tools of ${spec.server}@${spec.version} not loaded: ${(listed && listed.error) || 'no answer'}`);
      unavailable.push(spec.server);
      return [];
    }
    const out = [];
    for (const t of listed.tools) {
      if (!t || typeof t.name !== 'string' || !t.name) continue;
      out.push({
        server: spec.server,
        version: spec.version,
        ...(overlayId ? { overlay_id: overlayId } : {}),
        name: t.name,
        ...(typeof t.description === 'string' && t.description
          ? { description: t.description }
          : {}),
        ...(jsonObjectSchema(t.inputSchema) ? { schema: t.inputSchema } : {}),
      });
    }
    return out;
  }));
  // In cfg order, whichever answered first.
  const names = [...new Set(allowlist.map((s) => s && s.server).filter((n) => unavailable.includes(n)))];
  return { allowlist: expanded.flat(), unavailable: names };
}

async function wrapMcpTools(mcpTool, principal, publish, runId, stream, allowlist, sources) {
  // Legacy: no cfg.tools → single plain mcp_tool so input.tool can set server/name/version.
  if (!Array.isArray(allowlist)) {
    if (typeof mcpTool !== 'function') return [];
    return [
      bindMcpToolPlain(mcpTool, principal, publish, runId, stream, {
        name: 'mcp_tool',
        server: 'default',
        version: '1.0.0',
        description: 'Call an MCP tool via aura.rpc.mcp.tool',
      }),
    ];
  }
  const specs = allowlist.filter(allowlistEntry);
  if (!specs.length) return [];
  const toolFn = await tryLoadTool();
  if (typeof toolFn === 'function') {
    return specs.map((spec) =>
      bindMcpToolLc(toolFn, mcpTool, principal, publish, runId, stream, spec, sources),
    );
  }
  return specs.map((spec) =>
    bindMcpToolPlain(mcpTool, principal, publish, runId, stream, spec),
  );
}

/**
 * Fallback when langchain createAgent is unavailable — still honors stream frames.
 */
async function stubAgentLoop(ctx, tools, publish) {
  const inputText =
    ctx.input && typeof ctx.input.text === 'string' ? ctx.input.text : '';
  const reply = ctx.memoryText
    ? `ack:${inputText || 'ok'}|mem:${String(ctx.memoryText).slice(0, 64)}`
    : `ack:${inputText || 'ok'}`;

  if (ctx.stream && publish) {
    const chunk = reply.length > 24 ? reply.slice(0, 24) : reply;
    await publish(ctx.run_id, { type: 'token', text: chunk });
    if (reply.length > 24) {
      await publish(ctx.run_id, {
        type: 'token',
        text: reply.slice(24),
      });
    }
  }

  const toolReq = ctx.input && ctx.input.tool;
  const toolResult = await invokeMatchedTool(
    matchInputTool(tools, toolReq),
    toolReq || {},
  );
  return { text: reply, toolResult, mode: 'stub_agent_loop' };
}

function matchInputTool(tools, toolReq) {
  if (!toolReq || !tools || !tools.length) return null;
  const name = toolReq.name || toolReq.tool;
  if (tools.length === 1 && tools[0].name === 'mcp_tool') return tools[0];
  return tools.find((t) => t.name === name) || null;
}

async function invokeMatchedTool(matched, toolReq) {
  if (!matched) return null;
  const args =
    (toolReq && toolReq.arguments && typeof toolReq.arguments === 'object'
      ? toolReq.arguments
      : null) ||
    (toolReq && typeof toolReq === 'object' ? toolReq : {}) ||
    {};
  if (typeof matched.invoke === 'function') {
    // Plain MCP wrapper expects {tool,server,version,arguments}; LC tool takes args.
    if (matched._auraPlainMcp || matched.name === 'mcp_tool') {
      return matched.invoke({
        tool: toolReq.name || toolReq.tool,
        server: toolReq.server || 'default',
        version: toolReq.version || '1.0.0',
        arguments: args,
      });
    }
    return matched.invoke(args);
  }
  return null;
}

function subAgentTools(ctx, stack, depth, publish, opts) {
  const specs =
    ctx.cfg && Array.isArray(ctx.cfg.sub_agents) ? ctx.cfg.sub_agents : [];
  if (depth >= MAX_AGENT_DEPTH) return [];
  return specs
    .filter(
      (spec) =>
        spec &&
        typeof spec.name === 'string' &&
        spec.name &&
        typeof spec.version === 'string' &&
        spec.version,
    )
    .map((spec) => ({
      name: `subagent_${spec.name}`,
      description: spec.description || spec.name,
      invoke: async (input) => {
        const childKey = agentKey(spec.name, spec.version);
        if (stack.includes(childKey)) {
          const err = new Error('agent_cycle');
          err.status = 400;
          throw err;
        }
        if (depth + 1 > MAX_AGENT_DEPTH) {
          const err = new Error('agent_depth_exceeded');
          err.status = 400;
          throw err;
        }
        if (typeof ctx.resolve !== 'function') {
          const err = new Error('resolve_rpc_required');
          err.status = 500;
          throw err;
        }
        const resolved = await ctx.resolve({
          tenant_id: ctx.principal && ctx.principal.tenant_id,
          kind: 'agent',
          name: spec.name,
          version: spec.version,
          principal: ctx.principal,
        });
        if (!resolved || resolved.type === 'control.resolve.error') {
          const err = new Error('sub_agent_not_active');
          err.status = 404;
          throw err;
        }
        const text =
          (input && (input.text || input.task || input.query)) ||
          (typeof input === 'string' ? input : '');
        if (isA2aEntrypoint(resolved.source && resolved.source.entrypoint)) {
          return a2aRunTurn({
            run_id: ctx.run_id,
            agent: spec.name,
            version: spec.version,
            session_id: ctx.session_id,
            input: { text: String(text) },
            cfg: resolved.cfg || {},
            secrets_ref: (resolved && resolved.secrets_ref) || null,
            secret_refs: (resolved && resolved.secret_refs) || null,
            resolveSecrets: ctx.resolveSecrets,
            stream: ctx.stream,
            publishStream: ctx.publishStream,
            runControl: ctx.runControl,
            a2aFetch: ctx.a2aFetch,
          });
        }
        return createAgentRunTurn(
          {
            run_id: ctx.run_id,
            agent: spec.name,
            version: spec.version,
            session_id: ctx.session_id,
            input: { text: String(text) },
            principal: ctx.principal,
            cfg: (resolved && resolved.cfg) || {},
            secrets_ref: (resolved && resolved.secrets_ref) || null,
            packed: ctx.packed,
            memoryText: ctx.memoryText,
            memory: ctx.memory,
            now: ctx.now,
            timezone: ctx.timezone,
            stream: ctx.stream,
            publishStream: ctx.publishStream,
            mcpTool: ctx.mcpTool,
            resolve: ctx.resolve,
            depth: depth + 1,
            agentStack: stack,
            llmGatewayBaseUrl: ctx.llmGatewayBaseUrl,
            traceparent: ctx.traceparent,
            capture_content: ctx.capture_content,
            llmTransport: ctx.llmTransport,
            createAgent: ctx.createAgent,
            chatModel: ctx.chatModel,
            runControl: ctx.runControl,
          },
          opts,
        );
      },
    }));
}

/**
 * @param {object} ctx — same shape as handler defaultRunTurn
 * @param {object} [opts]
 */
// Conversation history sent to the LLM (DESIGN «대화 이력» · parity with python run_turn).
const HISTORY_MAX_MESSAGES = 12;
const HISTORY_MAX_CHARS = 6000;
const HISTORY_MAX_MESSAGE_CHARS = 2000;

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && typeof p === 'object' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
  }
  return '';
}

/**
 * Prior user/assistant text turns (AG-UI messages) → bounded LLM history.
 * Drops a trailing user message equal to the current input (AG-UI threads include it).
 */
function historyMessages(raw, currentText) {
  if (!Array.isArray(raw)) return [];
  let msgs = [];
  for (const m of raw) {
    if (!m || typeof m !== 'object' || (m.role !== 'user' && m.role !== 'assistant')) continue;
    const text = messageText(m.content).trim();
    if (text) msgs.push({ role: m.role, content: text.slice(0, HISTORY_MAX_MESSAGE_CHARS) });
  }
  const cur = String(currentText || '').trim().slice(0, HISTORY_MAX_MESSAGE_CHARS);
  const last = msgs[msgs.length - 1];
  if (last && last.role === 'user' && last.content === cur) msgs.pop();
  msgs = msgs.slice(-HISTORY_MAX_MESSAGES);
  const out = [];
  let total = 0;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    total += msgs[i].content.length;
    if (total > HISTORY_MAX_CHARS) break;
    out.unshift(msgs[i]);
  }
  return out;
}

async function createAgentRunTurn(ctx, opts) {
  const o = opts || {};
  const depth = ctx.depth || 1;
  if (depth > MAX_AGENT_DEPTH) {
    const err = new Error('agent_depth_exceeded');
    err.status = 400;
    throw err;
  }
  const stack = Array.isArray(ctx.agentStack) ? ctx.agentStack.slice() : [];
  if (ctx.agent && ctx.version && stack.includes(agentKey(ctx.agent, ctx.version))) {
    const err = new Error('agent_cycle');
    err.status = 400;
    throw err;
  }
  if (ctx.agent && ctx.version) stack.push(agentKey(ctx.agent, ctx.version));

  const stream = ctx.stream !== false;
  const rawPublish = ctx.publishStream;
  const agentName = ctx.agent || null;
  const publish = async (id, frame) => {
    if (!rawPublish) return undefined;
    return rawPublish(id, withAgent(frame, agentName));
  };
  // For the approval gate in the handler: which agent asks, and what its own cfg adds (hitl-approval.md §3.5).
  const mcpTool =
    typeof ctx.mcpTool === 'function'
      ? (req) =>
          ctx.mcpTool({
            ...req,
            _gate: { ...req._gate, agent: agentName, approval_required: tightened(ctx.cfg && ctx.cfg.tools, req) },
          })
      : ctx.mcpTool;
  const { allowlist, unavailable } = await expandServerTools(
    mcpTool,
    ctx.principal,
    ctx.cfg && Array.isArray(ctx.cfg.tools) ? ctx.cfg.tools : undefined,
  );
  if (unavailable.length && stream) {
    await publish(ctx.run_id, { type: 'CUSTOM', name: 'tools.unavailable', value: { servers: unavailable } });
  }
  const { emitA2uiAndWait, DEFAULT_A2UI_CATALOG } = require('./a2ui');
  const a2uiEnabled = !(ctx.cfg && ctx.cfg.a2ui === false);
  const toolFn = await tryLoadTool();
  const a2uiTools =
    a2uiEnabled && typeof toolFn === 'function'
      ? [
          toolFn(
            async (input) => {
              const messages = (input && input.messages) || [];
              const out = await emitA2uiAndWait(
                { ...ctx, publishStream: publish, runControl: ctx.runControl },
                messages,
                {
                  wait: !!(input && input.wait_for_action),
                  surfaceId: input && input.surface_id,
                  timeoutMs: (input && input.timeout_ms) || 120000,
                  catalog: DEFAULT_A2UI_CATALOG,
                },
              );
              return JSON.stringify(out);
            },
            {
              name: 'emit_a2ui',
              description:
                'Emit A2UI surfaces (createSurface/updateComponents/…) to the client. Set wait_for_action to pause for a2ui.action.',
              schema: z.object({
                messages: z.array(z.record(z.any())),
                wait_for_action: z.boolean().optional(),
                surface_id: z.string().optional(),
                timeout_ms: z.number().optional(),
              }),
            },
          ),
        ]
      : [];

  // Sources belong to the root answer only (chat-answer-sources.md).
  const sources =
    depth === 1 && stream && typeof toolFn === 'function'
      ? createSourceCollector((Array.isArray(allowlist) ? allowlist : []).filter(allowlistEntry).map((s) => s.name), unavailable)
      : null;
  const tools = (
    await wrapMcpTools(
      mcpTool,
      ctx.principal,
      publish,
      ctx.run_id,
      stream,
      allowlist,
      sources,
    )
  )
    .concat(subAgentTools(ctx, stack, depth, publish, o))
    .concat(a2uiTools);

  let chatModel = o.chatModel || ctx.chatModel;
  if (!chatModel && ctx.llmGatewayBaseUrl) {
    assertFunctionLlmEgress(ctx.llmGatewayBaseUrl);
    chatModel = createGatewayChatModel({
      baseUrl: ctx.llmGatewayBaseUrl,
      tenantId: ctx.principal && ctx.principal.tenant_id,
      model: (ctx.cfg && ctx.cfg.model) || 'aura-default',
      transport: ctx.llmTransport,
      routePin: ctx.routePin || (ctx.cfg && ctx.cfg.route_pin) || null,
      temperature: cfgTemperature(ctx.cfg),
      trace: {
        traceparent: ctx.traceparent || null,
        sessionId: ctx.session_id || null,
        runId: ctx.run_id || null,
        captureContent: ctx.capture_content === true,
      },
      signal: ctx.runControl && ctx.runControl.signal,
    });
  }

  const createAgentInjected =
    o.createAgent !== undefined || (ctx && ctx.createAgent !== undefined);
  let createAgent =
    o.createAgent !== undefined ? o.createAgent : ctx.createAgent;

  const history = Array.isArray(ctx.history) ? ctx.history : [];
  const systemPrompt = composeSystemPrompt(
    ctx.cfg && ctx.cfg.system_prompt,
    tools.map((t) => t && t.name).filter((n) => n !== 'emit_a2ui'),
    ctx.memory || ctx.memoryText,
    { hasHistory: history.length > 0, unavailable, now: ctx.now, timezone: ctx.timezone, sources: !!(sources && sources.enabled) },
  );
  const userText =
    ctx.input && typeof ctx.input.text === 'string' ? ctx.input.text : '';
  const attachments = ctx.input && ctx.input.attachments;
  const userContent =
    Array.isArray(attachments) && attachments.length && !(!createAgentInjected && !chatModel)
      ? await userContentWithAttachments(userText, attachments, {
          tenantId: ctx.principal && ctx.principal.tenant_id,
          readRef: ctx.readAttachment || defaultReadRef(ctx.principal && ctx.principal.tenant_id),
        })
      : userText;
  const prior =
    sources && sources.enabled
      ? history.map((m) => (m.role === 'assistant' && typeof m.content === 'string' ? { ...m, content: stripHistoryMarkers(m.content) } : m))
      : history;
  const llmMessages = [...prior, { role: 'user', content: userContent }];

  // Skip langchain import when offline stub is enough (no Gateway model).
  if (!createAgentInjected && !chatModel) {
    return stubAgentLoop(ctx, tools, publish);
  }

  if (createAgent === undefined) {
    createAgent = await tryLoadCreateAgent();
  }
  if (typeof createAgent !== 'function') {
    return stubAgentLoop(ctx, tools, publish);
  }

  const agent = createAgent({
    model: chatModel || {
      async invoke() {
        return { content: 'ack' };
      },
    },
    tools,
    systemPrompt,
    name: ctx.agent,
  });

  // Cancel ends the loop at once, also while the model or a tool is being waited for.
  const abort = ctx.runControl && ctx.runControl.signal ? { signal: ctx.runControl.signal } : {};
  let result;
  let final;
  if (typeof agent.stream === 'function' && stream && publish) {
    // "messages": one chunk per model token → `token` frames as they arrive.
    // "values": full state → final answer text (the input messages are skipped).
    const iterable = await agent.stream(
      { messages: llmMessages },
      { streamMode: ['messages', 'values'], ...abort },
    );
    let text = '';
    let published = false;
    let sawState = false;
    let lastLen = 0;
    for await (const ev of iterable) {
      if (Array.isArray(ev) && ev.length === 2 && typeof ev[0] === 'string') {
        const [mode, payload] = ev;
        if (mode === 'messages') {
          const piece = modelTokenText(payload);
          if (piece) {
            published = true;
            await publish(ctx.run_id, { type: 'token', text: piece });
          }
        } else if (mode === 'values') {
          sawState = true;
          const t = extractStreamText(payload, llmMessages.length);
          final = payload;
          if (t) text = t;
        }
        continue;
      }
      // Agents that ignore streamMode yield plain state chunks: publish the growth.
      // "values" chunks repeat the input messages: skip them so a previous answer is not re-streamed.
      const piece = extractStreamText(ev, llmMessages.length);
      if (typeof piece === 'string' && piece && piece.length > lastLen) {
        const delta = piece.slice(lastLen);
        lastLen = piece.length;
        text = piece;
        if (delta) {
          published = true;
          await publish(ctx.run_id, { type: 'token', text: delta });
        }
      } else if (typeof piece === 'string' && piece && !text) {
        text = piece;
        published = true;
        await publish(ctx.run_id, { type: 'token', text: piece });
      }
    }
    if (text && !published) await publish(ctx.run_id, { type: 'token', text });
    if (!text && !sawState) {
      // LangGraph stream shapes vary; fall back to invoke for final text. Not after a final state:
      // that turn is over with an empty answer, and a second one would run its tools again.
      const out = await agent.invoke({ messages: llmMessages }, abort);
      final = out;
      text = String(evContent(out) || (out && out.content) || (out && out.text) || '');
      if (text) await publish(ctx.run_id, { type: 'token', text });
      result = { text, mode: 'create_agent_invoke' };
    } else {
      result = { text, mode: 'create_agent_stream' };
    }
  } else {
    const out = await agent.invoke({ messages: llmMessages }, abort);
    final = out;
    const text = String(
      evContent(out) || (out && out.content) || (out && out.text) || '',
    );
    if (stream && publish && text) {
      await publish(ctx.run_id, { type: 'token', text });
    }
    result = { text, mode: 'create_agent_invoke' };
  }

  const cut = cutAnswer(final);
  if (cut && stream) await publish(ctx.run_id, { type: 'CUSTOM', name: 'answer.truncated', value: cut });
  const cited = sources ? sources.finish(result.text) : null;
  if (cited) await publish(ctx.run_id, { type: 'CUSTOM', name: SOURCES_EVENT, value: cited });

  const toolReq = ctx.input && ctx.input.tool;
  result.toolResult = await invokeMatchedTool(
    matchInputTool(tools, toolReq),
    toolReq || {},
  );
  return result;
}

/** Whether the last model reply ended at the output limit (llm-gateway-model.js readReply). */
function cutAnswer(state) {
  const last = state && Array.isArray(state.messages) && state.messages[state.messages.length - 1];
  const meta = last && last.response_metadata;
  return meta && meta.finish_reason === 'length' ? { tool_call: meta.tool_call_dropped === true } : null;
}

function evContent(out) {
  const last = out && out.messages && out.messages.slice(-1)[0];
  return last && last.content;
}

function messageRole(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.getType === 'function') return msg.getType();
  if (msg.id && Array.isArray(msg.id) && msg.id[msg.id.length - 1]) {
    return String(msg.id[msg.id.length - 1]).toLowerCase();
  }
  if (msg.kwargs && msg.id && Array.isArray(msg.id)) {
    return String(msg.id[msg.id.length - 1] || '').toLowerCase();
  }
  return '';
}

function aiContent(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const role = messageRole(msg);
  // Serialized LangChain AIMessage id ends with "AIMessage".
  if (role && role !== 'ai' && role !== 'aimessage') return '';
  if (typeof msg.content === 'string' && msg.content) return msg.content;
  if (msg.kwargs && typeof msg.kwargs.content === 'string' && msg.kwargs.content) {
    return msg.kwargs.content;
  }
  return '';
}

/**
 * Text of one LangGraph `messages`-mode item ([messageChunk, metadata]) when it is a token of
 * this agent's own model call: AI chunks only, not tool output, not nested graphs.
 */
function modelTokenText(payload) {
  const [msg, meta] = Array.isArray(payload) ? payload : [payload, {}];
  const role = messageRole(msg);
  if (role !== 'ai' && role !== 'aimessagechunk' && role !== 'aimessage') return '';
  const ns = meta && typeof meta.langgraph_checkpoint_ns === 'string' ? meta.langgraph_checkpoint_ns : '';
  if (ns.includes('|')) return '';
  return msg && typeof msg.content === 'string' ? msg.content : '';
}

/** Pull assistant text from LangGraph createAgent stream chunks (AI only). */
function extractStreamText(ev, skip = 0) {
  if (!ev || typeof ev !== 'object') return '';
  if (typeof ev.content === 'string' && ev.content && messageRole(ev) === 'ai') {
    return ev.content;
  }
  if (Array.isArray(ev.messages) && ev.messages.length) {
    for (let i = ev.messages.length - 1; i >= skip; i -= 1) {
      const c = aiContent(ev.messages[i]);
      if (c) return c;
    }
  }
  for (const val of Object.values(ev)) {
    if (!val || typeof val !== 'object') continue;
    // node-keyed "updates" chunks carry only new messages: no input prefix to skip.
    if (Array.isArray(val.messages) && val.messages.length) {
      for (let i = val.messages.length - 1; i >= 0; i -= 1) {
        const c = aiContent(val.messages[i]);
        if (c) return c;
      }
    }
  }
  return '';
}

module.exports = {
  createAgentRunTurn,
  composeSystemPrompt,
  historyMessages,
  HISTORY_MAX_MESSAGES,
  HISTORY_MAX_CHARS,
  tryLoadCreateAgent,
  wrapMcpTools,
  stubAgentLoop,
  assertFunctionLlmEgress,
};
