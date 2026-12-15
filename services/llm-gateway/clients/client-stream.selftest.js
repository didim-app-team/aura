'use strict';

// stream: true + onDelta — Gateway SSE deltas → onDelta, final chat.completion → body.
const assert = require('assert');
const { createLlmGatewayClient, consumeChatSse } = require('./client');

const FINAL = {
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: '서울 맑음' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 2 },
};
const delta = (t) =>
  `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: t } }] })}\n\n`;
const SSE = `${delta('서울')}${delta(' 맑음')}data: ${JSON.stringify(FINAL)}\n\ndata: [DONE]\n\n`;

function chunked(text, size) {
  const bytes = new TextEncoder().encode(text);
  const parts = [];
  for (let i = 0; i < bytes.length; i += size) parts.push(bytes.slice(i, i + size));
  return parts;
}

async function main() {
  // Split mid-line and mid-UTF-8 sequence.
  const seen = [];
  const body = await consumeChatSse(chunked(SSE, 7), (d) => seen.push(d));
  assert.deepStrictEqual(seen, ['서울', ' 맑음']);
  assert.deepStrictEqual(body, FINAL);

  const origFetch = globalThis.fetch;
  try {
    let sent;
    globalThis.fetch = async (_url, init) => {
      sent = JSON.parse(init.body);
      return new Response(SSE, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const client = createLlmGatewayClient({ baseUrl: 'http://aura-llm-gateway.aura.svc:8080' });
    const deltas = [];
    const out = await client.chatCompletions({
      tenant_id: 't',
      model: 'm',
      messages: [],
      stream: true,
      onDelta: (d) => deltas.push(d),
    });
    assert.strictEqual(sent.stream, true);
    assert.ok(!('onDelta' in sent));
    assert.strictEqual(out.status, 200);
    assert.deepStrictEqual(deltas, ['서울', ' 맑음']);
    assert.strictEqual(out.body.choices[0].message.content, '서울 맑음');

    // Error after streaming started: final body carries status.
    globalThis.fetch = async () =>
      new Response(`${delta('부')}data: ${JSON.stringify({ error: 'stream_interrupted', status: 502 })}\n\ndata: [DONE]\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    const bad = await client.chatCompletions({ tenant_id: 't', model: 'm', messages: [], stream: true, onDelta: () => {} });
    assert.strictEqual(bad.status, 502);
    assert.strictEqual(bad.body.error, 'stream_interrupted');

    // Gateway answered plain JSON (cache hit / tool-only / old gateway): no deltas, same body.
    globalThis.fetch = async () =>
      new Response(JSON.stringify(FINAL), { status: 200, headers: { 'content-type': 'application/json' } });
    const plainDeltas = [];
    const plain = await client.chatCompletions({
      tenant_id: 't',
      model: 'm',
      messages: [],
      stream: true,
      onDelta: (d) => plainDeltas.push(d),
    });
    assert.strictEqual(plain.status, 200);
    assert.deepStrictEqual(plainDeltas, []);
    assert.deepStrictEqual(plain.body, FINAL);
  } finally {
    globalThis.fetch = origFetch;
  }
  console.log('client-stream.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
