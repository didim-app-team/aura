'use strict';

// What the user and the model are told when something fails: real LangChain createAgent, real
// GatewayChatModel and client, a local HTTP server in place of the LLM Gateway.
// Python parity: python/test_run_errors.py.
const assert = require('assert');
const http = require('http');
const { invokeOnce } = require('./handler');
const { createNatsDeps } = require('./nats-deps');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** One reply per LLM call; each is (req, res, body, callNo) => void. */
async function gateway(...replies) {
  const calls = [];
  const closed = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      calls.push(body);
      res.on('close', () => closed.push(!res.writableFinished));
      replies[Math.min(calls.length, replies.length) - 1](req, res, body);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    calls,
    closed,
    url: `http://127.0.0.1:${srv.address().port}`,
    stop: () => {
      srv.closeAllConnections();
      srv.close();
    },
  };
}

const json = (status, body) => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const completion = (message) => ({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message } }] });
const answer = (content) => json(200, completion({ content }));
const callTools = (...names) =>
  json(200, completion({
    content: '',
    tool_calls: names.map((name, i) => ({ id: `c${i}`, type: 'function', function: { name, arguments: '{}' } })),
  }));
const delta = (content) => `data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content } }] })}\n\n`;

const truncated = (r) => r.events.filter((e) => e.type === 'CUSTOM' && e.name === 'answer.truncated').map((e) => e.value);

const TOOLS = [{ server: 'mail', version: '1', name: 'send_mail' }];

async function run(gw, { stream = true, tools, mcpTool, control, deps } = {}) {
  const events = [];
  const captured = [];
  const started = Date.now();
  let out;
  let err;
  try {
    out = await invokeOnce(
      {
        run_id: 'r1', agent: 'a', version: '1', session_id: 's1', stream,
        input: { text: 'hi' }, principal: { id: 'u', tenant_id: 't' },
      },
      {
        llmGatewayBaseUrl: gw.url,
        resolve: async (r) => (r.kind === 'agent'
          ? { runtime: 'nodejs', cfg: { a2ui: false, ...(tools ? { tools } : {}) }, source: { entrypoint: 'aura:createAgent' } }
          : { runtime: 'nodejs' }),
        recall: async () => ({ items: [] }),
        mcpTool: mcpTool || (async () => assert.fail('no tool call expected')),
        publishStream: async (_id, e) => events.push(e),
        publishCapture: async (e) => captured.push(e),
        ...(control ? { subscribeControl: control } : {}),
        ...deps,
      },
    );
  } catch (e) {
    err = e;
  }
  return { out, err, events, captured, ms: Date.now() - started, types: events.map((e) => e.type) };
}

function assertRunError(r, code) {
  const last = r.events[r.events.length - 1];
  assert.strictEqual(last && last.type, 'RUN_ERROR', `last event: ${JSON.stringify(last)}`);
  assert.strictEqual(last.code, code);
  assert.ok(!r.types.includes('RUN_FINISHED'));
  assert.ok(r.err, 'the task must fail');
  assert.strictEqual(r.captured.length, 0, 'a failed turn is not remembered');
}

const tests = {
  async 'an LLM Gateway error ends the run with an error'() {
    for (const [status, error, code] of [
      [502, 'all_providers_failed', 'llm_unavailable'],
      [503, 'circuit_open', 'llm_unavailable'],
      [429, 'rate_limited', 'llm_rate_limited'],
      [402, 'budget_exceeded', 'llm_budget_exceeded'],
      [413, 'too large', 'llm_request_rejected'],
    ]) {
      const gw = await gateway(json(status, { error, aura: { attempts: [{ message: 'connect 10.1.2.3:11434' }] } }));
      const r = await run(gw);
      assertRunError(r, code);
      assert.ok(!JSON.stringify(r.events).includes('10.1.2.3'), 'no internals on the stream');
      const plain = await run(gw, { stream: false });
      assert.strictEqual(plain.err && plain.err.code, code);
      gw.stop();
    }
  },

  async 'the reason reaches the caller when the error frame cannot be sent'() {
    const gw = await gateway(json(502, { error: 'all_providers_failed' }));
    const publishStream = async (_id, e) => {
      if (e.type === 'RUN_ERROR') throw new Error('nats_unavailable');
    };
    assert.strictEqual((await run(gw, { deps: { publishStream } })).err.code, 'llm_unavailable');
    gw.stop();
  },

  async 'an answer that is not one is an error'() {
    for (const reply of [
      json(200, {}),
      json(200, { error: 'x' }),
      (_q, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>');
      },
    ]) {
      const gw = await gateway(reply);
      assertRunError(await run(gw), 'llm_invalid_response');
      gw.stop();
    }
  },

  async 'a stream that breaks off is an error'() {
    const sse = (tail) => (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(delta('서울은'));
      setTimeout(() => tail(res), 20);
    };
    for (const tail of [
      (res) => res.end(`data: ${JSON.stringify({ error: 'stream_interrupted', status: 502 })}\n\ndata: [DONE]\n\n`),
      (res) => res.end(),
      (res) => res.destroy(),
    ]) {
      const gw = await gateway(sse(tail));
      const r = await run(gw);
      assertRunError(r, 'llm_stream_interrupted');
      assert.ok(r.types.includes('TEXT_MESSAGE_END'), 'the partial text is closed');
      gw.stop();
    }
  },

  async 'an unreachable LLM Gateway is an error'() {
    const gw = await gateway(answer('x'));
    gw.stop();
    const r = await run(gw);
    assertRunError(r, 'llm_unavailable');
    assert.ok(!JSON.stringify(r.events).includes('127.0.0.1'));
  },

  async 'unexpected errors do not reach the stream as they are'() {
    const gw = await gateway(answer('x'));
    const r = await run(gw, { deps: { runTurn: async () => { throw new Error('pg: password for aura@10.0.0.1'); } } });
    assertRunError(r, 'agent_failed');
    assert.ok(!JSON.stringify(r.events).includes('10.0.0.1'));
    gw.stop();
  },

  async 'an empty last answer does not run the agent again'() {
    let sent = 0;
    const gw = await gateway(callTools('send_mail'), answer(''), callTools('send_mail'), answer(''));
    const r = await run(gw, { tools: TOOLS, mcpTool: async () => { sent += 1; return { ok: true }; } });
    assert.ifError(r.err);
    assert.strictEqual(sent, 1);
    gw.stop();
  },

  async 'servers whose tools could not be loaded are named to the model and the user'() {
    const gw = await gateway(answer('ok'));
    const r = await run(gw, {
      tools: [{ server: 'cal', version: '1' }, { server: 'drive', version: '1' }, { server: 'mail', version: '1' }],
      mcpTool: async (q) => {
        if (q.server === 'cal') throw new Error('TIMEOUT');
        if (q.server === 'drive') return { ok: false, error: 'bundle_checksum_mismatch' };
        return { ok: true, tools: [{ name: 'send_mail', inputSchema: { type: 'object' } }] };
      },
    });
    assert.ifError(r.err);
    const system = gw.calls[0].messages[0].content;
    assert.match(system, /\[Unavailable tools\][^]*cal[^]*drive/);
    assert.ok(!/\[Unavailable tools\][^]*mail/.test(system));
    assert.deepStrictEqual(gw.calls[0].tools.map((t) => t.function.name), ['send_mail']);
    const notice = r.events.filter((e) => e.type === 'CUSTOM' && e.name === 'tools.unavailable');
    assert.deepStrictEqual(notice.map((e) => e.value), [{ servers: ['cal', 'drive'] }]);
    const parts = r.captured[0].payload.recent_turns[1].parts;
    assert.deepStrictEqual(parts[0], { type: 'tools-unavailable', servers: ['cal', 'drive'] });
    gw.stop();
  },

  async 'an answer cut at the output limit is kept and the user is told'() {
    const cut = { object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: '바다는 인' }, finish_reason: 'length' }] };
    const sse = (_q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`${delta('바다는')}${delta(' 인')}data: ${JSON.stringify(cut)}\n\ndata: [DONE]\n\n`);
    };
    for (const reply of [sse, json(200, cut)]) {
      const gw = await gateway(reply);
      const r = await run(gw);
      assert.ifError(r.err);
      assert.ok(!('max_tokens' in gw.calls[0]), 'the LLM Gateway sets the limit');
      assert.strictEqual(r.types[r.types.length - 1], 'RUN_FINISHED');
      assert.deepStrictEqual(truncated(r), [{ tool_call: false }]);
      const turn = r.captured[0].payload.recent_turns[1];
      assert.strictEqual(turn.content, '바다는 인', 'the notice is not part of the answer');
      assert.deepStrictEqual(turn.parts, [{ type: 'text', text: '바다는 인' }, { type: 'answer-truncated', toolCall: false }]);
      gw.stop();
    }
    const gw = await gateway(answer('끝.'));
    assert.deepStrictEqual(truncated(await run(gw)), []);
    gw.stop();
  },

  async 'a tool call cut at the output limit is not run'() {
    const call = (args) => ({ id: 'c', type: 'function', function: { name: 'send_mail', arguments: args } });
    for (const [finish, calls] of [
      ['length', [call('{"to":"a@x","body":"안녕')]],
      // The provider may close the JSON of the cut call itself.
      ['length', [call('{}'), call('{"to":"a@x"}')]],
      ['tool_calls', [call('{"to":"a@x","body":"안녕')]],
    ]) {
      const gw = await gateway(json(200, {
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '보내겠습니다.', tool_calls: calls }, finish_reason: finish }],
      }));
      const r = await run(gw, { tools: TOOLS });
      assert.ifError(r.err);
      assert.strictEqual(gw.calls.length, 1);
      assert.ok(!r.types.some((t) => t.startsWith('TOOL_CALL')), r.types.join());
      assert.deepStrictEqual(truncated(r), [{ tool_call: true }]);
      assert.strictEqual(r.captured[0].payload.recent_turns[1].content, '보내겠습니다.');
      gw.stop();
    }
  },

  async 'tool lists are loaded side by side'() {
    const gw = await gateway(answer('ok'));
    const r = await run(gw, {
      tools: ['a', 'b', 'c', 'd'].map((server) => ({ server, version: '1' })),
      mcpTool: async (q) => { await delay(200); return { ok: true, tools: [{ name: `${q.server}_t` }] }; },
    });
    assert.ok(r.ms < 600, `${r.ms}ms`);
    assert.deepStrictEqual(gw.calls[0].tools.map((t) => t.function.name), ['a_t', 'b_t', 'c_t', 'd_t']);
    gw.stop();
  },

  async 'a failed tool call says so to the model and ends its card'() {
    for (const [fail, error] of [
      [async () => ({ type: 'mcp.tool.error', ok: false, error: 'bundle_checksum_mismatch' }), 'bundle_checksum_mismatch'],
      [async () => ({ type: 'mcp.tool.done', ok: false, result: { ok: false, error: 'quota' } }), 'quota'],
      // The Python mcp_invoke says ok: true whatever the tool returned.
      [async () => ({ type: 'mcp.tool.done', ok: true, result: { ok: false, error: 'quota' } }), 'quota'],
      [async () => ({ type: 'mcp.tool.done', ok: true, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } }), 'tool_error'],
      [async () => ({ component: 'executor', reason: 'capacity_exceeded', message: 'x' }), 'tool_unavailable'],
      [async () => { throw Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' }); }, 'tool_timeout'],
      [async () => { throw Object.assign(new Error('503'), { code: '503' }); }, 'tool_unavailable'],
      [async () => { throw new Error('Unexpected token < in JSON'); }, 'tool_call_failed'],
    ]) {
      const gw = await gateway(callTools('send_mail'), answer('failed, sorry'));
      const r = await run(gw, { tools: TOOLS, mcpTool: fail });
      assert.ifError(r.err);
      const told = gw.calls[1].messages.find((m) => m.role === 'tool').content;
      assert.match(told, /^TOOL CALL FAILED/, told);
      assert.ok(told.includes(error), told);
      const result = r.events.find((e) => e.type === 'TOOL_CALL_RESULT');
      assert.strictEqual(result && result.error, error);
      gw.stop();
    }
  },

  async 'cancel stops the LLM call in progress'() {
    let hang;
    const reached = new Promise((r) => (hang = r));
    for (const start of [() => {}, (res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(delta('a')); }]) {
      const gw = await gateway((_q, res) => { start(res); hang(); });
      const r = await run(gw, {
        control: async function* () { await reached; await delay(50); yield { type: 'cancel' }; },
      });
      assertRunError(r, 'cancelled');
      assert.ok(r.ms < 2000, `${r.ms}ms`);
      await delay(50);
      assert.deepStrictEqual(gw.closed, [true], 'the connection to the Gateway is dropped');
      gw.stop();
    }
  },

  async 'no tool runs after cancel'() {
    let cancel;
    const pressed = new Promise((r) => (cancel = r));
    const gw = await gateway((q, res, b) => { cancel(); setTimeout(() => callTools('send_mail')(q, res, b), 50); }, answer('done'));
    const ran = [];
    const r = await run(gw, {
      tools: TOOLS,
      mcpTool: async (q) => { ran.push(q.tool); return { ok: true }; },
      control: async function* () { await pressed; yield { type: 'cancel' }; },
    });
    assertRunError(r, 'cancelled');
    assert.deepStrictEqual(ran, []);
    gw.stop();
  },

  async 'cancel while the tool is being looked up still stops it'() {
    const gw = await gateway(callTools('send_mail'), answer('done'));
    const ran = [];
    let cancel;
    const pressed = new Promise((r) => (cancel = r));
    const r = await run(gw, {
      tools: TOOLS,
      mcpTool: async (q) => { ran.push(q.tool); return { ok: true }; },
      control: async function* () { await pressed; yield { type: 'cancel' }; },
      deps: {
        resolve: async (q) => {
          if (q.kind === 'mcp') { cancel(); await delay(50); return { runtime: 'nodejs' }; }
          return { runtime: 'nodejs', cfg: { a2ui: false, tools: TOOLS } };
        },
      },
    });
    assertRunError(r, 'cancelled');
    assert.deepStrictEqual(ran, []);
    gw.stop();
  },

  async 'only tool calls wait longer than the rpc-bridge'() {
    const seen = [];
    const n = await createNatsDeps({
      nc: { request: async (subject, _d, o) => { seen.push([subject, o.timeout]); return { data: Buffer.from('{}') }; } },
    });
    await n.resolve({});
    await n.recall({});
    await n.mcpTool({});
    await n.mcpTool({}, { timeoutMs: 3000 });
    const BRIDGE_MS = 25000; // services/nats-rpc-bridge DEFAULT_FETCH_TIMEOUT_MS
    assert.deepStrictEqual(seen.slice(0, 2).map((s) => s[1]), [5000, 5000]);
    assert.ok(seen[2][1] > BRIDGE_MS && seen[2][1] < 30000, String(seen[2][1]));
    assert.strictEqual(seen[3][1], 3000);
  },

  async 'a tool call is given only the time the Function has left'() {
    const gw = await gateway(callTools('send_mail'), answer('x'));
    const waits = [];
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;
    try {
      const mcpTool = async (_q, meta) => { waits.push(meta.timeoutMs); return { ok: true }; };
      await run(gw, { tools: TOOLS, mcpTool });
      const late = (ms) => ({
        resolve: async (q) => {
          if (q.kind === 'mcp') skew += ms;
          return { runtime: 'nodejs', cfg: { a2ui: false, tools: TOOLS } };
        },
      });
      gw.calls.length = 0;
      await run(gw, { tools: TOOLS, mcpTool, deps: late(105000) });
      assert.strictEqual(waits[0], 27000);
      assert.ok(waits[1] > 0 && waits[1] <= 10000, String(waits[1]));
      gw.calls.length = 0;
      const r = await run(gw, { tools: TOOLS, mcpTool, deps: late(118000) });
      assert.strictEqual(waits.length, 2, 'no time left: not started');
      assert.strictEqual(r.events.find((e) => e.type === 'TOOL_CALL_RESULT').error, 'run_time_exceeded');
    } finally {
      Date.now = realNow;
      gw.stop();
    }
  },
};

(async () => {
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed += 1;
      console.log(`FAIL ${name}\n     ${String(e && e.message).split('\n').slice(0, 6).join('\n     ')}`);
    }
  }
  console.log(failed ? `run-errors.selftest: ${failed} FAILED` : 'run-errors.selftest: PASS');
  process.exit(failed ? 1 : 0);
})();
