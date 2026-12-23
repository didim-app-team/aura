'use strict';

/**
 * Default LLM Gateway transport must stay async (fetch) — parity with client.py httpx.
 */
const assert = require('assert');
const { createLlmGatewayClient } = require('./client');

async function main() {
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      status: 200,
      async json() {
        return { choices: [{ message: { content: 'ok' } }] };
      },
    };
  };
  try {
    const client = createLlmGatewayClient({
      baseUrl: 'http://aura-llm-gateway.aura.svc:8080',
    });
    const out = await client.chatCompletions({
      tenant_id: '11111111-1111-4111-8111-111111111111',
      model: 'aura-default',
      messages: [{ role: 'user', content: 'hi' }],
      route_pin: 'simple',
      max_tokens: 32,
    });
    assert.strictEqual(out.status, 200);
    assert.strictEqual(out.body.choices[0].message.content, 'ok');
    assert.strictEqual(calls.length, 1);
    assert.ok(String(calls[0].url).endsWith('/v1/chat/completions'));
    assert.strictEqual(
      calls[0].init.headers['x-aura-tenant-id'],
      '11111111-1111-4111-8111-111111111111',
    );
    assert.strictEqual(calls[0].init.headers['x-aura-route-pin'], 'simple');
    assert.strictEqual(calls[0].init.method, 'POST');

    const seen = {};
    const withTransport = createLlmGatewayClient({
      baseUrl: 'http://aura-llm-gateway.aura.svc:8080',
      transport: async (req) => {
        Object.assign(seen, req);
        return { status: 201, body: { ok: true } };
      },
    });
    const tOut = await withTransport.chatCompletions({
      tenant_id: '11111111-1111-4111-8111-111111111111',
      model: 'm',
      messages: [],
    });
    assert.strictEqual(tOut.status, 201);
    assert.strictEqual(seen.path, '/v1/chat/completions');
    assert.strictEqual(seen.headers.traceparent, undefined);

    // Trace context for the LLM Gateway span (agent-observability-phoenix.md §2).
    const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    await withTransport.chatCompletions({
      tenant_id: 't',
      model: 'm',
      messages: [],
      traceparent: tp,
      session_id: 'sess-1',
      run_id: 'run-1',
    });
    assert.strictEqual(seen.headers.traceparent, tp);
    assert.strictEqual(seen.headers['x-aura-session-id'], 'sess-1');
    assert.strictEqual(seen.headers['x-aura-run-id'], 'run-1');
    assert.ok(!('traceparent' in seen.body) && !('run_id' in seen.body), 'trace context is headers only');
    assert.strictEqual(seen.headers['x-aura-capture-content'], undefined, 'capture off unless opted in');

    // Tenant content-capture opt-in (agent-observability-phoenix.md §4): true only.
    await withTransport.chatCompletions({ tenant_id: 't', model: 'm', messages: [], capture_content: true });
    assert.strictEqual(seen.headers['x-aura-capture-content'], 'true');
    assert.ok(!('capture_content' in seen.body));
    await withTransport.chatCompletions({ tenant_id: 't', model: 'm', messages: [], capture_content: 'true' });
    assert.strictEqual(seen.headers['x-aura-capture-content'], undefined, 'only boolean true opts in');
  } finally {
    globalThis.fetch = origFetch;
  }
  console.log('client.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
