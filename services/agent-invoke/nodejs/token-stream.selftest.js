'use strict';

// Token streaming: each model token → one `token` frame (LangGraph `messages` mode); the
// final answer text comes from the last `values` state.
const assert = require('assert');
const { createAgentRunTurn } = require('./run-turn-create-agent');
const { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } = require('@langchain/core/messages');

const BASE = 'http://aura-llm-gateway.aura.svc.cluster.local:8080';

function ctx(extra) {
  const tokens = [];
  return {
    tokens,
    ctx: {
      run_id: 'run-t',
      stream: true,
      input: { text: '서울 날씨' },
      principal: { id: 'u', tenant_id: 't' },
      memoryText: '',
      cfg: { a2ui: false },
      publishStream: async (_id, frame) => {
        if (frame && frame.type === 'token') tokens.push(frame.text);
      },
      ...extra,
    },
  };
}

async function main() {
  // 1) Shape: messages-mode chunks published as they come; tool and nested chunks skipped.
  let modes;
  let { tokens, ctx: c } = ctx();
  let out = await createAgentRunTurn(c, {
    createAgent: () => ({
      async *stream(_input, opts) {
        modes = opts && opts.streamMode;
        const meta = { langgraph_node: 'model', langgraph_checkpoint_ns: 'model:1' };
        yield ['messages', [new AIMessageChunk({ content: '서울은' }), meta]];
        yield ['messages', [new ToolMessage({ content: '{"t":7}', tool_call_id: 'c' }), { langgraph_node: 'tools' }]];
        yield ['messages', [new AIMessageChunk({ content: 'nested' }), { langgraph_node: 'model', langgraph_checkpoint_ns: 'tools:1|model:2' }]];
        yield ['messages', [new AIMessageChunk({ content: ' 맑음' }), meta]];
        yield ['values', { messages: [new HumanMessage('서울 날씨'), new AIMessage('서울은 맑음')] }];
      },
      async invoke() {
        throw new Error('invoke fallback not expected');
      },
    }),
  });
  assert.ok(Array.isArray(modes) && modes.includes('messages') && modes.includes('values'));
  assert.deepStrictEqual(tokens, ['서울은', ' 맑음']);
  assert.strictEqual(out.text, '서울은 맑음');

  // 2) Real createAgent + GatewayChatModel: Gateway deltas reach the run stream one by one.
  ({ tokens, ctx: c } = ctx({
    llmGatewayBaseUrl: BASE,
    llmTransport: async (req) => {
      const pieces = ['서울은', ' 지금', ' 맑음'];
      if (req.onDelta) for (const p of pieces) await req.onDelta(p);
      return {
        status: 200,
        body: { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: pieces.join('') } }] },
      };
    },
  }));
  out = await createAgentRunTurn(c);
  assert.deepStrictEqual(tokens, ['서울은', ' 지금', ' 맑음']);
  assert.strictEqual(out.text, '서울은 지금 맑음');

  // 3) Gateway without SSE (plain JSON): whole answer still published once. The turn's trace
  // context reaches the Gateway as headers (agent-observability-phoenix.md §2).
  const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  const gwHeaders = [];
  ({ tokens, ctx: c } = ctx({
    llmGatewayBaseUrl: BASE,
    traceparent: tp,
    session_id: 'sess-t',
    llmTransport: async (req) => {
      gwHeaders.push(req.headers);
      return {
        status: 200,
        body: { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '한 번에' } }] },
      };
    },
  }));
  out = await createAgentRunTurn(c);
  assert.deepStrictEqual(tokens, ['한 번에']);
  assert.strictEqual(out.text, '한 번에');
  assert.strictEqual(gwHeaders[0].traceparent, tp);
  assert.strictEqual(gwHeaders[0]['x-aura-session-id'], 'sess-t');
  assert.strictEqual(gwHeaders[0]['x-aura-run-id'], 'run-t');
  assert.strictEqual(gwHeaders[0]['x-aura-capture-content'], undefined);

  // 4) Tenant content-capture opt-in (agent-observability-phoenix.md §4) reaches the Gateway.
  const capHeaders = [];
  ({ ctx: c } = ctx({
    llmGatewayBaseUrl: BASE,
    capture_content: true,
    llmTransport: async (req) => {
      capHeaders.push(req.headers);
      return {
        status: 200,
        body: { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }] },
      };
    },
  }));
  await createAgentRunTurn(c);
  assert.strictEqual(capHeaders[0]['x-aura-capture-content'], 'true');

  console.log('token-stream.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
