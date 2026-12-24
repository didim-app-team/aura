'use strict';

/**
 * LangChain BaseChatModel that only talks to Aura LLM Gateway (§9.4).
 * Always runs assertFunctionLlmEgress before any call.
 * When model is aura-auto, re-sends X-Aura-Route-Pin from last served tier (M5.1).
 */

const path = require('path');
const fs = require('fs');
const {
  BaseChatModel,
} = require('@langchain/core/language_models/chat_models');
const {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  SystemMessage,
  ToolMessage,
} = require('@langchain/core/messages');
const {
  convertToOpenAITool,
} = require('@langchain/core/utils/function_calling');
const { ChatGenerationChunk } = require('@langchain/core/outputs');
const { LlmError, llmErrorCode } = require('./run-errors');

function loadGatewayClient() {
  const candidates = [
    path.join(__dirname, 'llm-gateway-client.js'), // archive layout
    path.join(__dirname, '..', '..', 'llm-gateway', 'clients', 'client.js'), // monorepo
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return require(p);
  }
  throw new Error('llm_gateway_client_missing');
}

const {
  assertFunctionLlmEgress,
  createLlmGatewayClient,
} = loadGatewayClient();

const AUTO_MODEL = 'aura-auto';

/**
 * LangChain message content → OpenAI `content` string. Text blocks (createAgent wraps the
 * system prompt as `[{type:'text', text}]`) are joined as plain text; stringifying them sent
 * the model a JSON array with escaped newlines. Other block kinds keep the JSON form.
 */
function contentText(content) {
  if (typeof content === 'string') return content;
  if (content == null) return '';
  if (
    Array.isArray(content) &&
    content.every((p) => typeof p === 'string' || (p && p.type === 'text' && typeof p.text === 'string'))
  ) {
    return content.map((p) => (typeof p === 'string' ? p : p.text)).join('');
  }
  return JSON.stringify(content);
}

/** LangChain image block → OpenAI `image_url` part (null when not an image block). */
function imagePart(p) {
  if (!p || typeof p !== 'object') return null;
  if (p.type === 'image_url') {
    const url = typeof p.image_url === 'string' ? p.image_url : p.image_url && p.image_url.url;
    return typeof url === 'string' && url ? { type: 'image_url', image_url: { url } } : null;
  }
  if (p.type === 'image') {
    if (typeof p.url === 'string' && p.url) return { type: 'image_url', image_url: { url: p.url } };
    const mime = p.mimeType || p.mime_type;
    if (typeof p.data === 'string' && p.data && typeof mime === 'string') {
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${p.data}` } };
    }
  }
  return null;
}

/**
 * User content: text-only → string (contentText) · text + images → OpenAI parts
 * (attachments, see attachments.js) · anything else keeps the JSON form.
 */
function userContent(content) {
  if (!Array.isArray(content) || !content.some((p) => imagePart(p))) return contentText(content);
  const parts = [];
  for (const p of content) {
    if (typeof p === 'string') parts.push({ type: 'text', text: p });
    else if (p && p.type === 'text' && typeof p.text === 'string') parts.push({ type: 'text', text: p.text });
    else {
      const img = imagePart(p);
      if (!img) return JSON.stringify(content);
      parts.push(img);
    }
  }
  return parts;
}

function toOpenAiMessages(messages) {
  return (messages || []).map((m) => {
    if (SystemMessage.isInstance(m)) {
      return {
        role: 'system',
        content: contentText(m.content),
      };
    }
    if (HumanMessage.isInstance(m)) {
      return {
        role: 'user',
        content: userContent(m.content),
      };
    }
    if (ToolMessage.isInstance(m)) {
      return {
        role: 'tool',
        content: contentText(m.content),
        tool_call_id: m.tool_call_id,
      };
    }
    if (AIMessage.isInstance(m)) {
      const out = {
        role: 'assistant',
        content: contentText(m.content),
      };
      if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
        out.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments:
              typeof tc.args === 'string'
                ? tc.args
                : JSON.stringify(tc.args || {}),
          },
        }));
      }
      return out;
    }
    if (m && typeof m === 'object' && m.role) {
      return m;
    }
    return { role: 'user', content: String((m && m.content) || m || '') };
  });
}

/** Tool calls of a reply; null when the arguments of one are not whole. */
function parseToolCalls(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  let whole = true;
  const calls = raw.map((tc, i) => {
    const fn = tc && tc.function ? tc.function : tc;
    let args = {};
    const rawArgs = fn && fn.arguments;
    if (typeof rawArgs === 'string') {
      try {
        args = JSON.parse(rawArgs || '{}');
      } catch {
        whole = false;
      }
    } else if (rawArgs && typeof rawArgs === 'object') {
      args = rawArgs;
    } else if (tc && tc.args && typeof tc.args === 'object') {
      args = tc.args;
    }
    return {
      id: (tc && tc.id) || `call_${i}`,
      name: (fn && fn.name) || (tc && tc.name) || 'unknown',
      args,
      type: 'tool_call',
    };
  });
  return whole ? calls : null;
}

/**
 * Text and tool calls of a reply. One that ended at the output limit carries `finish_reason: 'length'`
 * (run-turn-create-agent tells the user). None of its tool calls is run: the provider may have closed the
 * JSON of the cut one itself.
 */
function readReply({ message, finish }) {
  const content = typeof message.content === 'string' ? message.content : '';
  const calls = parseToolCalls(message.tool_calls);
  const cut = finish === 'length' || !calls;
  if (!cut) return { content, toolCalls: calls, metadata: {} };
  const dropped = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
  return { content, toolCalls: [], metadata: { finish_reason: 'length', tool_call_dropped: dropped } };
}

/**
 * @param {{ baseUrl: string, tenantId: string, model?: string, transport?: Function, routePin?: string|null, boundTools?: any[], maxTokens?: number, temperature?: number, trace?: { traceparent?: string|null, sessionId?: string|null, runId?: string|null, captureContent?: boolean }, signal?: AbortSignal }} fields
 */
class GatewayChatModel extends BaseChatModel {
  constructor(fields) {
    const f = fields && typeof fields === 'object' ? fields : {};
    super(f);
    if (!f.baseUrl || typeof f.baseUrl !== 'string') {
      const err = new Error('base_url_required');
      err.code = 'base_url_required';
      throw err;
    }
    assertFunctionLlmEgress(f.baseUrl);
    if (!f.tenantId || typeof f.tenantId !== 'string') {
      const err = new Error('tenant_id_required');
      err.code = 'tenant_id_required';
      throw err;
    }
    this._auraGateway = true;
    this.baseUrl = f.baseUrl;
    this.tenantId = f.tenantId;
    this.modelName = f.model || 'aura-default';
    this.transport = f.transport;
    this.boundTools = Array.isArray(f.boundTools) ? f.boundTools : [];
    this.maxTokens = f.maxTokens != null ? f.maxTokens : undefined; // the LLM Gateway has the default
    this.temperature =
      typeof f.temperature === 'number' && Number.isFinite(f.temperature)
        ? f.temperature
        : undefined;
    this._routePin =
      f.routePin != null && f.routePin !== '' ? String(f.routePin) : null;
    this.trace = f.trace && typeof f.trace === 'object' ? f.trace : null;
    /** Aborts the call in progress (run cancel). */
    this.signal = f.signal;
    this._client = createLlmGatewayClient({
      baseUrl: f.baseUrl,
      transport: f.transport,
    });
  }

  _llmType() {
    return 'aura-llm-gateway';
  }

  /**
   * LangChain createAgent binds tools here; Gateway keeps tool execution on the agent.
   */
  bindTools(tools) {
    return new GatewayChatModel({
      baseUrl: this.baseUrl,
      tenantId: this.tenantId,
      model: this.modelName,
      transport: this.transport,
      routePin: this._routePin,
      boundTools: tools || [],
      maxTokens: this.maxTokens,
      temperature: this.temperature,
      trace: this.trace,
      signal: this.signal,
    });
  }

  getRoutePin() {
    return this._routePin;
  }

  _buildRequest(messages) {
    const openaiMsgs = toOpenAiMessages(messages);
    const req = {
      tenant_id: this.tenantId,
      model: this.modelName,
      messages: openaiMsgs,
    };
    if (this.maxTokens !== undefined) req.max_tokens = this.maxTokens;
    if (this.temperature !== undefined) {
      req.temperature = this.temperature;
    }
    if (this.boundTools && this.boundTools.length) {
      req.tools = this.boundTools.map((t) => convertToOpenAITool(t));
    }
    if (this.modelName === AUTO_MODEL && this._routePin) {
      req.route_pin = this._routePin;
    }
    if (this.trace) {
      req.traceparent = this.trace.traceparent || undefined;
      req.session_id = this.trace.sessionId || undefined;
      req.run_id = this.trace.runId || undefined;
      if (this.trace.captureContent === true) req.capture_content = true;
    }
    return req;
  }

  _rememberRoute(body) {
    if (
      this.modelName === AUTO_MODEL &&
      body &&
      body.aura &&
      body.aura.route &&
      body.aura.route.tier
    ) {
      this._routePin = String(body.aura.route.tier);
    }
  }

  /** The answer in a Gateway reply. Anything else is an error, never an empty answer. */
  _answer(res, streamed) {
    const body = res && res.body;
    const status = res && res.status;
    if (typeof status === 'number' && (status < 200 || status > 299)) {
      const error = body && body.error;
      throw new LlmError(llmErrorCode(status, error), { status, error, aura: body && body.aura });
    }
    const choice = body && Array.isArray(body.choices) && body.choices[0];
    const msg = choice && choice.message;
    if (!msg || typeof msg !== 'object') {
      throw new LlmError(streamed ? 'llm_stream_interrupted' : 'llm_invalid_response', { status, error: body && body.error });
    }
    this._rememberRoute(body);
    return readReply({ message: msg, finish: choice.finish_reason });
  }

  _callFailed(err, streamed) {
    if (this.signal && this.signal.aborted) return Object.assign(new Error('cancelled'), { code: 'cancelled' });
    const cause = err && err.cause && err.cause.message;
    return new LlmError(streamed ? 'llm_stream_interrupted' : 'llm_unavailable', cause || String(err && err.message));
  }

  async _generate(messages, _options) {
    let res;
    try {
      res = await this._client.chatCompletions({ ...this._buildRequest(messages), signal: this.signal });
    } catch (err) {
      throw this._callFailed(err, false);
    }
    const { content, toolCalls, metadata } = this._answer(res, false);
    const ai = new AIMessage({
      content,
      tool_calls: toolCalls.length ? toolCalls : undefined,
      response_metadata: metadata,
    });
    return {
      generations: [{ text: content, message: ai }],
      llmOutput: { raw: res },
    };
  }

  /**
   * Token streaming (LangGraph `messages` mode / model.stream): Gateway SSE deltas → one
   * AIMessageChunk each. Tool calls and content the Gateway did not stream (cache hit ·
   * tool-only reply) come from the final body.
   */
  async *_streamResponseChunks(messages, _options, runManager) {
    const queue = [];
    let wake = null;
    let finished = false;
    let res;
    let failure;
    const signal = () => {
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    };
    this._client
      .chatCompletions({
        ...this._buildRequest(messages),
        stream: true,
        signal: this.signal,
        onDelta: (piece) => {
          queue.push(piece);
          signal();
        },
      })
      .then(
        (r) => {
          res = r;
        },
        (e) => {
          failure = e;
        },
      )
      .finally(() => {
        finished = true;
        signal();
      });

    let streamed = '';
    const emit = async (text, extra) => {
      const chunk = new ChatGenerationChunk({
        text,
        message: new AIMessageChunk({ content: text, ...(extra || {}) }),
      });
      if (text) await runManager?.handleLLMNewToken(text, undefined, undefined, undefined, undefined, { chunk });
      return chunk;
    };
    for (;;) {
      if (queue.length) {
        const piece = queue.shift();
        streamed += piece;
        yield await emit(piece);
        continue;
      }
      if (finished) break;
      await new Promise((r) => {
        wake = r;
      });
    }
    if (failure) throw this._callFailed(failure, streamed);

    const { content, toolCalls, metadata } = this._answer(res, streamed);
    if (!streamed && content) yield await emit(content);
    if (toolCalls.length) {
      yield await emit('', {
        tool_call_chunks: toolCalls.map((tc, index) => ({
          id: tc.id,
          name: tc.name,
          args: JSON.stringify(tc.args || {}),
          index,
          type: 'tool_call_chunk',
        })),
      });
    }
    const cut = Boolean(metadata.finish_reason);
    if (cut || (!streamed && !content && !toolCalls.length)) yield await emit('', { response_metadata: metadata });
  }
}

/**
 * @param {{ baseUrl: string, tenantId: string, model?: string, transport?: Function, routePin?: string|null, maxTokens?: number, temperature?: number, signal?: AbortSignal }} opts
 */
function createGatewayChatModel(opts) {
  return new GatewayChatModel(opts);
}

module.exports = {
  assertFunctionLlmEgress,
  createLlmGatewayClient,
  createGatewayChatModel,
  GatewayChatModel,
  AUTO_MODEL,
  contentText,
  userContent,
  toOpenAiMessages,
};
