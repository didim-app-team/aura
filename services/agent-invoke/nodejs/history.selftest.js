'use strict';

// Conversation history → LLM messages (parity: python test_run_turn / test_handler history tests).
const assert = require('assert');
const {
  createAgentRunTurn,
  historyMessages,
  HISTORY_MAX_MESSAGES,
  HISTORY_MAX_CHARS,
} = require('./run-turn-create-agent');
const { invokeOnce } = require('./handler');

const HISTORY = [
  { role: 'user', content: '오늘 날씨' },
  { role: 'assistant', content: '지역을 알려주세요' },
];

function ctx(extra) {
  return {
    run_id: 'run-h',
    stream: false,
    input: { text: '서울' },
    principal: { id: 'u', tenant_id: 't' },
    memoryText: '',
    cfg: { a2ui: false },
    ...extra,
  };
}

async function main() {
  // normalize: roles, text parts, drop empty + trailing current input
  assert.deepStrictEqual(
    historyMessages(
      [
        { role: 'system', content: 'ignored' },
        { role: 'user', content: '오늘 날씨' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '지역을 ' },
            { type: 'text', text: '알려주세요' },
          ],
        },
        { role: 'tool', content: 'ignored' },
        { role: 'assistant', content: '' },
        { role: 'user', content: '서울' },
      ],
      '서울',
    ),
    HISTORY,
  );
  assert.deepStrictEqual(historyMessages(undefined, 'x'), []);
  assert.deepStrictEqual(historyMessages('bad', 'x'), []);

  // caps: most recent N, total chars, per-message chars
  const many = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `m${i}`,
  }));
  const capped = historyMessages(many, 'now');
  assert.strictEqual(capped.length, HISTORY_MAX_MESSAGES);
  assert.strictEqual(capped[capped.length - 1].content, 'm39');
  const big = historyMessages(
    Array.from({ length: 5 }, () => ({ role: 'user', content: 'x'.repeat(5000) })),
    'now',
  );
  assert.ok(big.reduce((n, m) => n + m.content.length, 0) <= HISTORY_MAX_CHARS);
  assert.ok(big.every((m) => m.content.length <= 2000));

  // invoke path: history precedes current input
  const payloads = [];
  const out = await createAgentRunTurn(ctx({ history: HISTORY }), {
    createAgent: () => ({
      async invoke(p) {
        payloads.push(p);
        return { messages: [...p.messages, { role: 'ai', content: '서울은 맑아요', getType: () => 'ai' }] };
      },
    }),
  });
  assert.strictEqual(out.text, '서울은 맑아요');
  assert.deepStrictEqual(payloads[0].messages, [...HISTORY, { role: 'user', content: '서울' }]);

  // stream path: LangGraph "values" chunks echo the input history; the previous
  // assistant answer must not be streamed as this turn's text.
  const tokens = [];
  const ai = (content) => ({ content, getType: () => 'ai' });
  const human = (content) => ({ content, getType: () => 'human' });
  const streamed = await createAgentRunTurn(
    ctx({
      stream: true,
      history: HISTORY,
      publishStream: async (_id, frame) => {
        if (frame && frame.type === 'token') tokens.push(frame.text);
      },
    }),
    {
      createAgent: () => ({
        async *stream() {
          const input = [human('오늘 날씨'), ai('지역을 알려주세요'), human('서울')];
          yield { messages: input };
          yield { messages: [...input, ai('서울은')] };
          yield { messages: [...input, ai('서울은 맑아요')] };
        },
        async invoke() {
          throw new Error('invoke fallback not expected');
        },
      }),
    },
  );
  assert.strictEqual(streamed.text, '서울은 맑아요');
  assert.strictEqual(tokens.join(''), '서울은 맑아요');
  assert.ok(!tokens.join('').includes('지역을'), 'previous answer leaked into stream');

  // handler: task.messages (Chat UI) → ctx.history; capture carries agent identity
  let seenHistory;
  let seenMemory;
  const captures = [];
  const done = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000bb',
      agent: 'demo',
      version: '1.0.0',
      session_id: 'sess-h',
      stream: false,
      input: { text: '서울' },
      messages: [...HISTORY, { role: 'user', content: '서울' }],
      principal: { id: 'user-1', tenant_id: '11111111-1111-1111-1111-111111111111' },
    },
    {
      llmGatewayBaseUrl: null,
      resolve: async () => ({ type: 'control.resolve.done', cfg: {} }),
      recall: async () => ({
        items: [
          { memory_type: 'short_term', content: 'this-session', session_id: 'sess-h' },
          { memory_type: 'episodic', content: 'other-session', session_id: 'sess-old' },
        ],
      }),
      mcpTool: async () => ({ ok: true }),
      publishStream: async () => {},
      publishCapture: async (env) => captures.push(env),
      runTurn: async (c) => {
        seenHistory = c.history;
        seenMemory = c.memory;
        return { text: 'ok' };
      },
    },
  );
  assert.strictEqual(done.type, 'agent.invoke.done');
  assert.deepStrictEqual(seenHistory, HISTORY);
  // recall split by session: this session = conversation, others = notes (agent-inject-contract)
  assert.deepStrictEqual(seenMemory, { conversation: 'this-session', notes: 'other-session' });
  assert.strictEqual(captures[0].payload.agent_name, 'demo');
  assert.strictEqual(captures[0].payload.agent_version, '1.0.0');

  // memory inject evidence is a non-text frame (Gateway → RAW; Chat UI does not render it)
  const frames = [];
  await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000cc',
      agent: 'demo',
      version: '1.0.0',
      session_id: 'sess-m',
      stream: true,
      input: { text: 'hi' },
      principal: { id: 'user-1', tenant_id: '11111111-1111-1111-1111-111111111111' },
    },
    {
      llmGatewayBaseUrl: null,
      resolve: async () => ({ type: 'control.resolve.done', cfg: {} }),
      recall: async () => ({ items: [{ memory_type: 'short_term', content: 'likes tea' }] }),
      mcpTool: async () => ({ ok: true }),
      publishStream: async (_id, frame) => frames.push(frame),
      publishCapture: async () => {},
      runTurn: async () => ({ text: 'ok' }),
    },
  );
  // publishStream already carries AG-UI events: evidence must arrive as RAW, never as text content.
  const raw = frames.filter((f) => f.type === 'RAW' && f.event && f.event.type === 'memory.injected');
  assert.strictEqual(raw.length, 1, 'inject evidence frame expected');
  assert.strictEqual(raw[0].event.text, 'mem:likes tea');
  assert.ok(
    !frames.some((f) => f.type === 'TEXT_MESSAGE_CONTENT' && String(f.delta).startsWith('mem:')),
    'mem: evidence leaked into the answer text',
  );

  console.log('history.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
