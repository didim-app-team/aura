'use strict';

// GatewayChatModel streaming: Gateway SSE deltas → AIMessageChunk per piece; tool calls and
// non-streamed (JSON) replies still arrive whole.
const assert = require('assert');
const { createGatewayChatModel } = require('./llm-gateway-model');
const { HumanMessage } = require('@langchain/core/messages');

const BASE = 'http://aura-llm-gateway.aura.svc.cluster.local:8080';

function model(reply, { stream = true } = {}) {
  const seen = [];
  const m = createGatewayChatModel({
    baseUrl: BASE,
    tenantId: 't',
    model: 'aura-default',
    transport: async (req) => {
      seen.push(req);
      if (stream && req.onDelta) for (const p of reply.pieces) await req.onDelta(p);
      return { status: 200, body: reply.body };
    },
  });
  return { m, seen };
}

const body = (content, toolCalls) => ({
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
});

async function collect(m) {
  const chunks = [];
  for await (const c of await m.stream([new HumanMessage('서울 날씨')])) chunks.push(c);
  return chunks;
}

async function main() {
  // Streamed text: one chunk per delta, request sent with stream: true.
  let { m, seen } = model({ pieces: ['서울은', ' 맑음'], body: body('서울은 맑음') });
  let chunks = await collect(m);
  assert.strictEqual(seen[0].body.stream, true);
  assert.deepStrictEqual(
    chunks.map((c) => c.content).filter(Boolean),
    ['서울은', ' 맑음'],
  );
  let all = chunks.reduce((a, c) => a.concat(c));
  assert.strictEqual(all.content, '서울은 맑음');

  // Tool call reply (no content deltas): tool_calls survive aggregation.
  ({ m } = model({
    pieces: [],
    body: body('', [{ id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"latitude":37.5}' } }]),
  }));
  all = (await collect(m)).reduce((a, c) => a.concat(c));
  assert.strictEqual(all.tool_calls.length, 1);
  assert.strictEqual(all.tool_calls[0].name, 'weather');
  assert.deepStrictEqual(all.tool_calls[0].args, { latitude: 37.5 });
  assert.strictEqual(all.tool_calls[0].id, 'call_1');

  // Gateway answered plain JSON (cache hit / old gateway): content still comes through once.
  ({ m } = model({ pieces: ['ignored'], body: body('캐시 답변') }, { stream: false }));
  chunks = await collect(m);
  assert.deepStrictEqual(chunks.map((c) => c.content).filter(Boolean), ['캐시 답변']);

  // invoke() without a streaming callback keeps the plain (non-stream) request.
  ({ m, seen } = model({ pieces: [], body: body('plain') }));
  const msg = await m.invoke([new HumanMessage('x')]);
  assert.strictEqual(msg.content, 'plain');
  assert.ok(!seen[0].body.stream, 'invoke must not ask for SSE');

  // Trace context survives bindTools and reaches the Gateway as headers.
  const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  const traced = [];
  const tm = createGatewayChatModel({
    baseUrl: BASE,
    tenantId: 't',
    trace: { traceparent: tp, sessionId: 's1', runId: 'r1' },
    transport: async (req) => {
      traced.push(req);
      return { status: 200, body: body('ok') };
    },
  }).bindTools([]);
  await tm.invoke([new HumanMessage('x')]);
  assert.strictEqual(traced[0].headers.traceparent, tp);
  assert.strictEqual(traced[0].headers['x-aura-session-id'], 's1');
  assert.strictEqual(traced[0].headers['x-aura-run-id'], 'r1');
  assert.strictEqual(traced[0].headers['x-aura-capture-content'], undefined);

  // Tenant content-capture opt-in (agent-observability-phoenix.md §4) survives bindTools too.
  const capped = [];
  await createGatewayChatModel({
    baseUrl: BASE,
    tenantId: 't',
    trace: { traceparent: tp, captureContent: true },
    transport: async (req) => {
      capped.push(req);
      return { status: 200, body: body('ok') };
    },
  })
    .bindTools([])
    .invoke([new HumanMessage('x')]);
  assert.strictEqual(capped[0].headers['x-aura-capture-content'], 'true');

  console.log('llm-gateway-model-stream.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
