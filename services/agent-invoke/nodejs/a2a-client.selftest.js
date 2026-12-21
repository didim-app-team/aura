'use strict';

const assert = require('assert');
const {
  A2A_ENTRYPOINT,
  isA2aEntrypoint,
  buildA2aRequest,
  a2aRunTurn,
} = require('./a2a-client');
const { createAgentRunTurn } = require('./run-turn-create-agent');
const { invokeOnce } = require('./handler');

const ENDPOINT = 'https://remote.example.com/a2a';

function sse(events) {
  return events
    .map((result, i) => `data: ${JSON.stringify({ jsonrpc: '2.0', id: 'x', result, _i: i })}\n\n`)
    .join('');
}

/** Fake fetch: one scripted response per call; body streamed in given chunks. */
function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const r = responses[calls.length - 1] || { status: 200, json: { jsonrpc: '2.0', id: 'x', result: {} } };
    const text = r.sse != null ? r.sse : JSON.stringify(r.json);
    const chunks = r.chunks || [text];
    return {
      ok: (r.status || 200) < 300,
      status: r.status || 200,
      headers: {
        get: (k) =>
          k.toLowerCase() === 'content-type'
            ? r.sse != null
              ? 'text/event-stream'
              : 'application/json'
            : null,
      },
      body: {
        async *[Symbol.asyncIterator]() {
          for (const c of chunks) yield Buffer.from(c, 'utf8');
        },
      },
      async text() {
        return text;
      },
    };
  };
  fn.calls = calls;
  return fn;
}

function ctx(extra) {
  const frames = [];
  return {
    frames,
    run_id: 'run-a2a',
    agent: 'remote',
    version: '1',
    stream: true,
    input: { text: 'hello remote' },
    principal: { id: 'u', tenant_id: 't' },
    cfg: { a2a_endpoint: ENDPOINT },
    publishStream: async (_id, f) => {
      frames.push(f);
    },
    ...extra,
  };
}

async function rejects(p, re) {
  let err = null;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  assert.ok(err, `expected rejection ${re}`);
  assert.match(String(err.message), re);
  return err;
}

async function main() {
  assert.strictEqual(A2A_ENTRYPOINT, 'aura:a2a');
  assert.strictEqual(isA2aEntrypoint('aura:a2a'), true);
  assert.strictEqual(isA2aEntrypoint('aura:createAgent'), false);

  // Request shape: v1.0 JSON-RPC · ROLE_USER · text part · no client contextId
  const req = buildA2aRequest({ text: 'hi', streaming: true });
  assert.strictEqual(req.body.jsonrpc, '2.0');
  assert.strictEqual(req.body.method, 'SendStreamingMessage');
  assert.strictEqual(req.body.params.message.role, 'ROLE_USER');
  assert.deepStrictEqual(req.body.params.message.parts, [{ text: 'hi' }]);
  assert.ok(req.body.params.message.messageId);
  assert.ok(!('contextId' in req.body.params.message));
  assert.strictEqual(req.headers['A2A-Version'], '1.0');
  assert.strictEqual(req.headers.Accept, 'text/event-stream');
  assert.strictEqual(buildA2aRequest({ text: 'hi', streaming: false }).body.method, 'SendMessage');

  // Streaming: artifact text → token frames (tagged with agent) · COMPLETED · split chunks
  const stream = sse([
    { task: { id: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_WORKING' } } },
    { artifactUpdate: { taskId: 'task-1', contextId: 'ctx-1', artifact: { parts: [{ text: 'Hel' }] } } },
    { artifactUpdate: { taskId: 'task-1', contextId: 'ctx-1', artifact: { parts: [{ text: 'lo' }] } } },
    { statusUpdate: { taskId: 'task-1', contextId: 'ctx-1', status: { state: 'TASK_STATE_COMPLETED' } } },
  ]);
  const cut = Math.floor(stream.length / 2) + 3;
  const f1 = fakeFetch([{ sse: stream, chunks: [stream.slice(0, cut), stream.slice(cut)] }]);
  const c1 = ctx({ a2aFetch: f1 });
  const out1 = await a2aRunTurn(c1);
  assert.strictEqual(f1.calls[0].url, ENDPOINT);
  assert.strictEqual(f1.calls[0].body.params.message.parts[0].text, 'hello remote');
  assert.strictEqual(out1.text, 'Hello');
  assert.strictEqual(out1.mode, 'a2a');
  assert.deepStrictEqual(out1.a2a, {
    task_id: 'task-1',
    context_id: 'ctx-1',
    state: 'TASK_STATE_COMPLETED',
  });
  assert.deepStrictEqual(
    c1.frames.map((f) => [f.type, f.text, f.agent]),
    [
      ['token', 'Hel', 'remote'],
      ['token', 'lo', 'remote'],
    ],
  );

  // Non-streaming SendMessage → direct Message
  const f2 = fakeFetch([
    {
      json: {
        jsonrpc: '2.0',
        id: 'x',
        result: { message: { role: 'ROLE_AGENT', messageId: 'm', parts: [{ text: 'hi there' }] } },
      },
    },
  ]);
  const c2 = ctx({ a2aFetch: f2, cfg: { a2a_endpoint: ENDPOINT, a2a_streaming: false } });
  const out2 = await a2aRunTurn(c2);
  assert.strictEqual(f2.calls[0].body.method, 'SendMessage');
  assert.strictEqual(out2.text, 'hi there');
  assert.deepStrictEqual(c2.frames.map((f) => f.text), ['hi there']);

  // INPUT_REQUIRED: status message becomes the answer · turn ends normally
  const f3 = fakeFetch([
    {
      sse: sse([
        { task: { id: 'task-3', contextId: 'ctx-3', status: { state: 'TASK_STATE_WORKING' } } },
        {
          statusUpdate: {
            taskId: 'task-3',
            contextId: 'ctx-3',
            status: {
              state: 'TASK_STATE_INPUT_REQUIRED',
              message: { role: 'ROLE_AGENT', messageId: 'q', parts: [{ text: 'Where to?' }] },
            },
          },
        },
      ]),
    },
  ]);
  const out3 = await a2aRunTurn(ctx({ a2aFetch: f3 }));
  assert.strictEqual(out3.text, 'Where to?');
  assert.strictEqual(out3.a2a.state, 'TASK_STATE_INPUT_REQUIRED');

  // Terminal failures and transport errors
  const failed = fakeFetch([
    {
      sse: sse([
        { statusUpdate: { taskId: 't', contextId: 'c', status: { state: 'TASK_STATE_FAILED' } } },
      ]),
    },
  ]);
  await rejects(a2aRunTurn(ctx({ a2aFetch: failed })), /a2a_task_failed/);
  const rejected = fakeFetch([
    { json: { jsonrpc: '2.0', id: 'x', result: { task: { id: 't', status: { state: 'TASK_STATE_REJECTED' } } } } },
  ]);
  await rejects(
    a2aRunTurn(ctx({ a2aFetch: rejected, cfg: { a2a_endpoint: ENDPOINT, a2a_streaming: false } })),
    /a2a_task_rejected/,
  );
  const rpcErr = fakeFetch([
    { json: { jsonrpc: '2.0', id: 'x', error: { code: -32001, message: 'TaskNotFound' } } },
  ]);
  const e1 = await rejects(
    a2aRunTurn(ctx({ a2aFetch: rpcErr, cfg: { a2a_endpoint: ENDPOINT, a2a_streaming: false } })),
    /a2a_rpc_error/,
  );
  assert.strictEqual(e1.detail, 'TaskNotFound');
  await rejects(a2aRunTurn(ctx({ a2aFetch: fakeFetch([{ status: 502, json: {} }]) })), /a2a_http_502/);
  await rejects(a2aRunTurn(ctx({ a2aFetch: fakeFetch([]), cfg: {} })), /a2a_endpoint_required/);
  await rejects(
    a2aRunTurn(ctx({ a2aFetch: fakeFetch([]), cfg: { a2a_endpoint: 'file:///etc/passwd' } })),
    /a2a_endpoint_invalid/,
  );

  // cancel: stop reading, CancelTask(task id) best-effort, raise cancelled
  const runControl = { cancelled: false };
  const f4 = fakeFetch([
    {
      sse: sse([
        { task: { id: 'task-4', contextId: 'ctx-4', status: { state: 'TASK_STATE_WORKING' } } },
        { artifactUpdate: { taskId: 'task-4', artifact: { parts: [{ text: 'partial' }] } } },
        { statusUpdate: { taskId: 'task-4', status: { state: 'TASK_STATE_COMPLETED' } } },
      ]),
    },
    { json: { jsonrpc: '2.0', id: 'x', result: { id: 'task-4', status: { state: 'TASK_STATE_CANCELED' } } } },
  ]);
  const c4 = ctx({
    a2aFetch: f4,
    runControl,
    publishStream: async () => {
      runControl.cancelled = true;
    },
  });
  const e4 = await rejects(a2aRunTurn(c4), /cancelled/);
  assert.strictEqual(e4.code, 'cancelled');
  assert.strictEqual(f4.calls.length, 2);
  assert.strictEqual(f4.calls[1].body.method, 'CancelTask');
  assert.deepStrictEqual(f4.calls[1].body.params, { id: 'task-4' });

  // P2: cfg.sub_agents may point at an aura:a2a agent → tool runs the A2A adapter
  const f5 = fakeFetch([
    {
      sse: sse([
        { message: { role: 'ROLE_AGENT', messageId: 'm5', parts: [{ text: 'sub says hi' }] } },
      ]),
    },
  ]);
  let boundTools = null;
  const parentFrames = [];
  await createAgentRunTurn({
    run_id: 'run-parent',
    agent: 'parent',
    version: '1',
    stream: true,
    input: { text: 'delegate' },
    principal: { id: 'u', tenant_id: 't' },
    cfg: { sub_agents: [{ name: 'remote', version: '1', description: 'remote A2A' }] },
    publishStream: async (_id, f) => {
      parentFrames.push(f);
    },
    a2aFetch: f5,
    resolve: async (r) => {
      assert.strictEqual(r.kind, 'agent');
      assert.strictEqual(r.name, 'remote');
      return {
        type: 'control.resolve.done',
        cfg: { a2a_endpoint: ENDPOINT },
        source: { entrypoint: 'aura:a2a' },
      };
    },
    createAgent: (spec) => {
      boundTools = spec.tools;
      return { invoke: async () => ({ content: 'parent done' }) };
    },
  });
  const subTool = boundTools.find((t) => t.name === 'subagent_remote');
  assert.ok(subTool, 'subagent tool bound');
  const subOut = await subTool.invoke({ text: 'ask remote' });
  assert.strictEqual(subOut.text, 'sub says hi');
  assert.strictEqual(subOut.mode, 'a2a');
  assert.strictEqual(f5.calls[0].body.params.message.parts[0].text, 'ask remote');
  assert.ok(parentFrames.some((f) => f.type === 'token' && f.text === 'sub says hi' && f.agent === 'remote'));

  // Root: handler routes entrypoint=aura:a2a to the adapter (no createAgent / LLM Gateway)
  const f6 = fakeFetch([
    { sse: sse([{ message: { role: 'ROLE_AGENT', messageId: 'm6', parts: [{ text: 'root remote' }] } }]) },
  ]);
  const done = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000a2',
      agent: 'remote',
      version: '1',
      stream: false,
      input: { text: 'root ask' },
      principal: { id: 'u', tenant_id: 't' },
    },
    {
      resolve: async () => ({
        type: 'control.resolve.done',
        cfg: { a2a_endpoint: ENDPOINT },
        source: { entrypoint: 'aura:a2a' },
      }),
      recall: async () => ({ items: [] }),
      createAgent: () => {
        throw new Error('createAgent_should_not_run');
      },
      a2aFetch: f6,
    },
  );
  assert.strictEqual(done.type, 'agent.invoke.done');
  assert.strictEqual(f6.calls[0].body.params.message.parts[0].text, 'root ask');
  assert.strictEqual(JSON.stringify(done).includes('root remote'), true);

  // Default transport (global fetch) against a local SSE server
  const http = require('http');
  const seen = {};
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      seen.version = req.headers['a2a-version'];
      seen.body = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(sse([{ message: { role: 'ROLE_AGENT', messageId: 'h', parts: [{ text: 'over http' }] } }]));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const out7 = await a2aRunTurn(
      ctx({ cfg: { a2a_endpoint: `http://127.0.0.1:${srv.address().port}/a2a` } }),
    );
    assert.strictEqual(out7.text, 'over http');
    assert.strictEqual(seen.version, '1.0');
    assert.strictEqual(seen.body.method, 'SendStreamingMessage');
  } finally {
    srv.close();
  }

  console.log('a2a-client selftest: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
