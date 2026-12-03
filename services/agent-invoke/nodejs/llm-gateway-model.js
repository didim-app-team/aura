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
  HumanMessage,
  SystemMessage,
  ToolMessage,
} = require('@langchain/core/messages');
const {
  convertToOpenAITool,
} = require('@langchain/core/utils/function_calling');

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

function toOpenAiMessages(messages) {
  return (messages || []).map((m) => {
    if (SystemMessage.isInstance(m)) {
      return {
        role: 'system',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      };
    }
    if (HumanMessage.isInstance(m)) {
      return {
        role: 'user',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      };
    }
    if (ToolMessage.isInstance(m)) {
      return {
        role: 'tool',
        content:
          typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        tool_call_id: m.tool_call_id,
      };
    }
    if (AIMessage.isInstance(m)) {
      const out = {
        role: 'assistant',
        content:
          typeof m.content === 'string'
            ? m.content
            : m.content == null
              ? ''
              : JSON.stringify(m.content),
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

function parseToolCalls(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  return raw.map((tc, i) => {
    const fn = tc && tc.function ? tc.function : tc;
    let args = {};
    const rawArgs = fn && fn.arguments;
    if (typeof rawArgs === 'string') {
      try {
        args = JSON.parse(rawArgs || '{}');
      } catch {
        args = { _raw: rawArgs };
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
}

/**
 * @param {{ baseUrl: string, tenantId: string, model?: string, transport?: Function, routePin?: string|null, boundTools?: any[], maxTokens?: number }} fields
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
    this.maxTokens = f.maxTokens != null ? f.maxTokens : 1024;
    this._routePin =
      f.routePin != null && f.routePin !== '' ? String(f.routePin) : null;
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
    });
  }

  getRoutePin() {
    return this._routePin;
  }

  async _generate(messages, _options) {
    const openaiMsgs = toOpenAiMessages(messages);
    const req = {
      tenant_id: this.tenantId,
      model: this.modelName,
      messages: openaiMsgs,
      max_tokens: this.maxTokens,
    };
    if (this.boundTools && this.boundTools.length) {
      req.tools = this.boundTools.map((t) => convertToOpenAITool(t));
    }
    if (this.modelName === AUTO_MODEL && this._routePin) {
      req.route_pin = this._routePin;
    }
    const res = await this._client.chatCompletions(req);
    const body = res && res.body;
    if (
      this.modelName === AUTO_MODEL &&
      body &&
      body.aura &&
      body.aura.route &&
      body.aura.route.tier
    ) {
      this._routePin = String(body.aura.route.tier);
    }
    const choice = body && body.choices && body.choices[0];
    const msg = choice && choice.message ? choice.message : {};
    const content = typeof msg.content === 'string' ? msg.content : '';
    const toolCalls = parseToolCalls(msg.tool_calls);
    const ai = new AIMessage({
      content,
      tool_calls: toolCalls.length ? toolCalls : undefined,
    });
    return {
      generations: [{ text: content, message: ai }],
      llmOutput: { raw: res },
    };
  }
}

/**
 * @param {{ baseUrl: string, tenantId: string, model?: string, transport?: Function, routePin?: string|null, maxTokens?: number }} opts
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
};
