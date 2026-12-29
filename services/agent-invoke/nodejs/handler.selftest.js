'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  validateInvokeTask,
  packRecallItems,
  splitMemory,
  estimateTokens,
  buildStreamSubject,
  resolveLlmGatewayBaseUrl,
  DEFAULT_LLM_GATEWAY_URL,
  invokeOnce,
} = require('./handler');

/** Local stub — gateway rate-limit JS was removed with Rust cutover. */
function createMemoryKv() {
  const m = new Map();
  return {
    async get(k) {
      return m.has(k) ? m.get(k) : null;
    },
    async put(k, v) {
      m.set(k, v);
    },
  };
}

function createTenantRateLimiter(opts) {
  const o = opts || {};
  const kv = o.kv || createMemoryKv();
  const limits = o.limits || { ratePerSec: 1, burst: 1, maxInflight: 1 };
  const now = typeof o.now === 'function' ? o.now : () => Date.now();
  async function load(tenant) {
    const raw = await kv.get(`rl:${tenant}`);
    if (raw && typeof raw === 'object') return raw;
    return { tokens: limits.burst, runs: {}, updatedAt: now() };
  }
  async function save(tenant, st) {
    await kv.put(`rl:${tenant}`, st);
  }
  async function tryAcquire(tenant, runId) {
    const st = await load(tenant);
    st.runs = st.runs || {};
    if (st.runs[runId]) return { ok: true };
    const inflightN = Object.keys(st.runs).length;
    if (st.tokens < 1) {
      return { ok: false, error: 'rate_limited', status: 429 };
    }
    if (inflightN >= limits.maxInflight) {
      return { ok: false, error: 'max_inflight_exceeded', status: 429 };
    }
    st.tokens -= 1;
    st.runs[runId] = true;
    st.updatedAt = now();
    await save(tenant, st);
    return { ok: true };
  }
  async function ensureAdmitted(tenant, runId) {
    const st = await load(tenant);
    if (st.runs && st.runs[runId]) return { ok: true };
    return tryAcquire(tenant, runId);
  }
  return { tryAcquire, ensureAdmitted };
}

async function main() {
  const src = fs.readFileSync(path.join(__dirname, 'handler.js'), 'utf8');
  assert.ok(!/\brequire\(['"]pg['"]\)/.test(src), 'handler must not require pg directly');
  assert.ok(!/set_config/.test(src), 'handler must not call set_config (checkpoints.js owns it)');
  assert.ok(!/memory_items|memory_embeddings/.test(src), 'handler must not touch memory_*');

  // validate: identifiers only + principal.tenant_id required
  const ok = validateInvokeTask({
    run_id: '019a0000-0000-7000-8000-000000000001',
    agent: 'demo',
    version: '1.0.0',
    session_id: 'sess-1',
    stream: true,
    input: { text: 'hello' },
    principal: {
      id: 'user-1',
      tenant_id: '11111111-1111-1111-1111-111111111111',
    },
  });
  assert.strictEqual(ok.ok, true);

  assert.strictEqual(
    validateInvokeTask({
      agent: 'demo',
      version: '1.0.0',
      principal: { id: 'u', tenant_id: 't' },
    }).ok,
    false,
  );
  assert.strictEqual(
    validateInvokeTask({
      run_id: 'r1',
      agent: 'demo',
      version: '1.0.0',
      principal: { id: 'u' },
    }).ok,
    false,
  );
  const specPayload = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '../testdata/invoke_identifiers_only.json'),
      'utf8',
    ),
  );
  assert.strictEqual(
    validateInvokeTask(specPayload.invalid_spec).error,
    'identifiers_only',
  );

  assert.strictEqual(
    buildStreamSubject('019a0000-0000-7000-8000-000000000001'),
    'aura.stream.019a0000-0000-7000-8000-000000000001',
  );

  // packing: recall items[] only; slot budgets; no spill
  const packed = packRecallItems([
    { memory_type: 'short_term', content: 's1' },
    { memory_type: 'short_term', content: 's2' },
    { memory_type: 'short_term', content: 's3' },
    { memory_type: 'short_term', content: 's4' },
    { memory_type: 'short_term', content: 's5-drop' },
    { memory_type: 'episodic', content: 'e1' },
    { memory_type: 'long_term', content: 'l1' },
    { memory_type: 'semantic', content: 'sem1' },
  ]);
  assert.strictEqual(packed.short_term.length, 4);
  assert.ok(!packed.short_term.some((x) => x.content === 's5-drop'));
  assert.ok(packed.episodic.length >= 1);
  assert.ok(packed.long_term_semantic.length >= 1);
  // split: this session's items (any type) = current conversation; other sessions = notes.
  const split = splitMemory(
    packRecallItems([
      { memory_type: 'short_term', content: 'cur-st', session_id: 'S' },
      { memory_type: 'short_term', content: 'st-no-sid' },
      { memory_type: 'episodic', content: 'cur-ep', session_id: 'S' },
      { memory_type: 'episodic', content: 'other-ep', session_id: 'X' },
      { memory_type: 'long_term', content: 'lt-no-sid' },
      { memory_type: 'semantic', content: 'other-sem', session_id: 'X' },
    ]),
    'S',
  );
  assert.deepStrictEqual(split, { conversation: 'cur-st\nst-no-sid\ncur-ep', notes: 'other-ep\nlt-no-sid\nother-sem' });
  assert.deepStrictEqual(splitMemory(packRecallItems([]), 'S'), { conversation: '', notes: '' });
  // No session id → only short_term counts as the conversation.
  assert.strictEqual(splitMemory(packRecallItems([{ memory_type: 'episodic', content: 'e', session_id: 'S' }]), '').notes, 'e');
  assert.ok(estimateTokens('abcd') >= 1);
  assert.strictEqual(resolveLlmGatewayBaseUrl({}), undefined);
  assert.strictEqual(resolveLlmGatewayBaseUrl({ llmGatewayBaseUrl: null }), null);
  assert.ok(DEFAULT_LLM_GATEWAY_URL.includes('aura-llm-gateway'));

  const frames = [];
  const rpcCalls = { resolve: 0, recall: 0, mcp: 0 };
  const capturePubs = [];

  const done = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000aa',
      agent: 'demo',
      version: '1.0.0',
      session_id: 'sess-9',
      stream: true,
      input: { text: 'ping', tool: { server: 'demo-mcp', name: 'echo', arguments: { x: 1 } } },
      principal: {
        id: 'user-1',
        tenant_id: '11111111-1111-1111-1111-111111111111',
      },
    },
    {
      // Offline: no live Gateway — keep createAgent stub loop.
      llmGatewayBaseUrl: null,
      resolve: async (req) => {
        rpcCalls.resolve += 1;
        assert.strictEqual(req.kind, 'agent');
        assert.strictEqual(req.name, 'demo');
        assert.strictEqual(req.version, '1.0.0');
        return {
          type: 'control.resolve.done',
          cfg: { tone: 'brief' },
          secrets_ref: 'k8s:secret/demo',
          source: { entrypoint: 'aura:createAgent' },
        };
      },
      recall: async (req) => {
        rpcCalls.recall += 1;
        assert.strictEqual(req.tenant_id, '11111111-1111-1111-1111-111111111111');
        return {
          items: [
            { memory_type: 'short_term', content: 'prefer dark mode' },
            { memory_type: 'episodic', content: 'opened ticket yesterday' },
          ],
        };
      },
      mcpTool: async (req) => {
        rpcCalls.mcp += 1;
        assert.strictEqual(req.server, 'demo-mcp');
        assert.strictEqual(req.tool, 'echo');
        return { ok: true, result: { echoed: req.arguments } };
      },
      publishStream: async (runId, frame) => {
        frames.push({ runId, frame });
      },
      publishCapture: async (envelope) => {
        capturePubs.push(envelope);
      },
    },
  );

  assert.strictEqual(done.type, 'agent.invoke.done');
  assert.strictEqual(done.tenant_id, '11111111-1111-1111-1111-111111111111');
  assert.strictEqual(done.payload.run_id, '019a0000-0000-7000-8000-0000000000aa');
  assert.strictEqual(done.payload.agent, 'demo');
  assert.strictEqual(done.payload.version, '1.0.0');
  assert.ok(done.payload.output && typeof done.payload.output.text === 'string');
  // agent resolve (+ optional mcp server resolve)
  assert.ok(rpcCalls.resolve >= 1);
  assert.strictEqual(rpcCalls.recall, 1);
  assert.ok(rpcCalls.mcp >= 0);
  assert.strictEqual(capturePubs.length, 1);
  assert.strictEqual(capturePubs[0].type, 'memory.capture');
  assert.strictEqual(capturePubs[0].tenant_id, '11111111-1111-1111-1111-111111111111');
  assert.ok(capturePubs[0].payload && capturePubs[0].payload.text);
  assert.ok(capturePubs[0].payload.turn_id, 'capture payload must include turn_id cursor');
  assert.ok(
    capturePubs[0].payload.principal_id,
    'capture payload must carry principal_id (recall scopes durable memory by principal)',
  );
  assert.ok(
    Array.isArray(capturePubs[0].payload.recent_turns) &&
      capturePubs[0].payload.recent_turns.length >= 1,
    'capture payload must include recent_turns',
  );
  {
    const asst = capturePubs[0].payload.recent_turns.find((t) => t.role === 'assistant');
    assert.ok(asst, 'recent_turns must carry the assistant reply');
    assert.ok(
      Array.isArray(asst.parts) && asst.parts.some((p) => p.type === 'text' && p.text),
      'assistant turn must carry transcript parts collected from the AG-UI stream',
    );
  }
  assert.ok(
    capturePubs[0].payload.session_id != null ||
      capturePubs[0].payload.session_id === null,
  );

  const types = frames.map((f) => f.frame.type);
  // B+: aura.stream payload is AG-UI (+seq)
  assert.deepStrictEqual(types.slice(0, 1), ['RUN_STARTED']);
  assert.ok(
    types.includes('TEXT_MESSAGE_CONTENT') || types.includes('token'),
    'must emit content before done',
  );
  assert.strictEqual(types[types.length - 1], 'RUN_FINISHED');
  assert.ok(
    (types.indexOf('TEXT_MESSAGE_CONTENT') >= 0
      ? types.indexOf('TEXT_MESSAGE_CONTENT')
      : types.indexOf('token')) < types.indexOf('RUN_FINISHED'),
    'content before RUN_FINISHED (V3.1)',
  );
  for (const f of frames) {
    assert.strictEqual(f.runId, '019a0000-0000-7000-8000-0000000000aa');
    assert.ok(typeof f.frame.seq === 'number' && f.frame.seq >= 1);
  }
  const started = frames[0].frame;
  assert.strictEqual(started.runId, '019a0000-0000-7000-8000-0000000000aa');
  assert.strictEqual(started.threadId, 'sess-9');
  assert.strictEqual(started.agent, 'demo');
  assert.strictEqual(started.version, '1.0.0');

  // stream:false → no Core frames; still done event
  const batchFrames = [];
  const batch = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000bb',
      agent: 'batch',
      version: '0.1.0',
      stream: false,
      input: { text: 'batch' },
      principal: { id: 'u', tenant_id: 't1' },
    },
    {
      resolve: async () => ({ type: 'control.resolve.done', cfg: {}, secrets_ref: null }),
      recall: async () => ({ items: [] }),
      mcpTool: async () => {
        throw new Error('mcp_should_not_run');
      },
      publishStream: async (_runId, frame) => {
        batchFrames.push(frame);
      },
    },
  );
  assert.strictEqual(batch.type, 'agent.invoke.done');
  assert.strictEqual(batchFrames.length, 0);

  // plaintext secrets from resolve → reject (§1 #11)
  let secretsRejected = false;
  try {
    await invokeOnce(
      {
        run_id: '019a0000-0000-7000-8000-0000000000dd',
        agent: 'demo',
        version: '1.0.0',
        principal: { id: 'u', tenant_id: 't1' },
      },
      {
        resolve: async () => ({
          type: 'control.resolve.done',
          cfg: {},
          secrets_ref: null,
          secrets: { api_key: 'leak' },
        }),
        recall: async () => ({ items: [] }),
        publishStream: async () => {},
      },
    );
  } catch (err) {
    secretsRejected = err.message === 'secrets_plaintext_forbidden';
  }
  assert.ok(secretsRejected, 'must reject plaintext secrets from resolve');

  // identifiers-only: bundle dump rejected
  assert.strictEqual(
    validateInvokeTask({
      run_id: 'r',
      agent: 'a',
      version: '1',
      principal: { id: 'u', tenant_id: 't' },
      bundle: { uri: 's3://x' },
    }).ok,
    false,
  );

  // HTTP handler path
  const handler = require('./handler');
  const httpFrames = [];
  const res = await handler({
    request: {
      body: JSON.stringify({
        run_id: '019a0000-0000-7000-8000-0000000000cc',
        agent: 'demo',
        version: '1.0.0',
        stream: true,
        input: { text: 'hi' },
        principal: { id: 'u', tenant_id: 't2' },
      }),
    },
    // Offline: disable cluster LLM Gateway default + NATS capture on Fission entry.
    llmGatewayBaseUrl: null,
    resolve: async () => ({ type: 'control.resolve.done', cfg: {}, secrets_ref: null }),
    recall: async () => ({ items: [{ memory_type: 'short_term', content: 'ctx' }] }),
    mcpTool: async () => ({ ok: true }),
    publishCapture: async () => {},
    publishStream: async (_r, frame) => {
      httpFrames.push(frame);
    },
  });
  assert.strictEqual(res.status, 200);
  const body = JSON.parse(res.body);
  assert.strictEqual(body.type, 'agent.invoke.done');
  assert.ok(
    httpFrames.some((f) => f.type === 'TEXT_MESSAGE_CONTENT' || f.type === 'token'),
  );
  assert.ok(
    httpFrames.some((f) => f.type === 'RUN_FINISHED' || f.type === 'run.completed'),
  );

  const bad = await handler({
    request: { body: JSON.stringify({ agent: 'x' }) },
  });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(JSON.parse(bad.body).type, 'agent.invoke.error');

  // --- §2.2 bypass reconfirm (동일 KV · 초과=poison 4xx) ---
  const kvQ = createMemoryKv();
  const limitsQ = { ratePerSec: 1, burst: 1, maxInflight: 1 };
  const tQ = 1_700_000_200_000;
  const rlQ = createTenantRateLimiter({
    kv: kvQ,
    limits: limitsQ,
    now: () => tQ,
  });
  const runGw = '019a0000-0000-7000-8000-00000000gw01';
  const runBypass = '019a0000-0000-7000-8000-00000000byp1';
  assert.ok((await rlQ.tryAcquire('tenant-q', runGw)).ok);

  // Gateway-admitted run_id: idempotent pass, turn runs
  const framesGw = [];
  const doneGw = await invokeOnce(
    {
      run_id: runGw,
      agent: 'demo',
      version: '1.0.0',
      stream: true,
      input: { text: 'via-gw' },
      principal: { id: 'u', tenant_id: 'tenant-q' },
    },
    {
      rateLimiter: rlQ,
      resolve: async () => ({ type: 'control.resolve.done', cfg: {}, secrets_ref: null }),
      recall: async () => ({ items: [] }),
      publishStream: async (_r, f) => {
        framesGw.push(f);
      },
    },
  );
  assert.strictEqual(doneGw.type, 'agent.invoke.done');
  assert.ok(
    framesGw.some((f) => f.type === 'TEXT_MESSAGE_CONTENT' || f.type === 'token'),
  );

  // Bypass with empty bucket → poison error, no turn tokens
  const framesBy = [];
  let bypassRejected = false;
  try {
    await invokeOnce(
      {
        run_id: runBypass,
        agent: 'demo',
        version: '1.0.0',
        stream: true,
        input: { text: 'bypass' },
        principal: { id: 'u', tenant_id: 'tenant-q' },
      },
      {
        rateLimiter: rlQ,
        resolve: async () => {
          throw new Error('must_not_resolve');
        },
        recall: async () => {
          throw new Error('must_not_recall');
        },
        publishStream: async (_r, f) => {
          framesBy.push(f);
        },
      },
    );
  } catch (err) {
    bypassRejected =
      err.poison === true &&
      (err.message === 'rate_limited' || err.message === 'max_inflight_exceeded') &&
      (err.status === 429 || err.status === 422);
  }
  assert.ok(bypassRejected, 'bypass over quota must poison without turn');
  assert.ok(
    framesBy.some((f) => f.type === 'error' || f.type === 'RUN_ERROR'),
    'bypass reject should emit stream error frame',
  );
  assert.ok(
    !framesBy.some((f) => f.type === 'token' || f.type === 'TEXT_MESSAGE_CONTENT'),
  );

  const httpPoison = await handler({
    request: {
      body: JSON.stringify({
        run_id: '019a0000-0000-7000-8000-00000000byp2',
        agent: 'demo',
        version: '1.0.0',
        principal: { id: 'u', tenant_id: 'tenant-q' },
      }),
    },
    rateLimiter: rlQ,
    resolve: async () => ({ type: 'control.resolve.done', cfg: {}, secrets_ref: null }),
    recall: async () => ({ items: [] }),
    mcpTool: async () => ({ ok: true }),
    publishStream: async () => {},
  });
  assert.ok(httpPoison.status >= 400 && httpPoison.status < 500);
  assert.strictEqual(JSON.parse(httpPoison.body).type, 'agent.invoke.error');
  assert.strictEqual(JSON.parse(httpPoison.body).poison, true);

  const tenant = '11111111-1111-1111-1111-111111111111';
  const js =
    'module.exports.factory = function factory(cfg) {' +
    '  return { async runTurn() { return { text: "bundle:" + (cfg && cfg.flag) }; } };' +
    '};';
  const bytes = Buffer.from(js);
  const checksum = 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
  const bundleUri = `s3://aura-content/tenants/${tenant}/bundles/agent/demo/1/mod.js`;
  let fetches = 0;
  const { createBundleCache } = require('../../object-store/bundle-cache');
  const bundleCache = createBundleCache();
  async function bundleResolve(flag) {
    return {
      type: 'control.resolve.done',
      runtime: 'nodejs',
      cfg: { flag },
      secrets_ref: 'secret://demo',
      source: {
        entrypoint: 'main:factory',
        sig_uri: 's3://aura-content/tenants/' + tenant + '/bundles/agent/demo/1/sig',
        checksum,
        bundle_uri: bundleUri,
      },
    };
  }
  const bundleDeps = {
    recall: async () => ({ items: [] }),
    publishStream: async () => {},
    mcpTool: async () => ({ ok: true }),
    objectFetch: async () => {
      fetches += 1;
      return { status: 200, body: bytes };
    },
    objectEndpoint: 'http://rustfs.aura.svc.cluster.local:9000',
    objectRegion: 'us-east-1',
    objectAccessKeyId: 'lab-access',
    objectSecretAccessKey: 'lab-secret-not-for-logs',
    bundleCache,
  };
  const first = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000b1',
      agent: 'demo',
      version: '1.0.0',
      stream: false,
      principal: { id: 'user-1', tenant_id: tenant },
    },
    { ...bundleDeps, resolve: async () => bundleResolve('one') },
  );
  const second = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000b2',
      agent: 'demo',
      version: '1.0.0',
      stream: false,
      principal: { id: 'user-1', tenant_id: tenant },
    },
    { ...bundleDeps, resolve: async () => bundleResolve('two') },
  );
  assert.strictEqual(first.payload.output.text, 'bundle:one');
  assert.strictEqual(second.payload.output.text, 'bundle:two');
  assert.strictEqual(fetches, 1);

  // Bundle that already streams a token must not be republished by the handler (chat-ui concat).
  const streamJs =
    'module.exports.factory = function factory() {' +
    '  return { async runTurn(ctx) {' +
    '    if (ctx.publishStream) await ctx.publishStream(ctx.run_id, { type: "token", text: "ack:hi" });' +
    '    return { text: "ack:hi" };' +
    '  } };' +
    '};';
  const streamBytes = Buffer.from(streamJs);
  const streamChecksum =
    'sha256:' + crypto.createHash('sha256').update(streamBytes).digest('hex');
  const streamFrames = [];
  await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000b4',
      agent: 'demo',
      version: '1.0.0',
      stream: true,
      input: { text: 'hi' },
      principal: { id: 'user-1', tenant_id: tenant },
    },
    {
      resolve: async () => ({
        type: 'control.resolve.done',
        runtime: 'nodejs',
        cfg: {},
        source: {
          entrypoint: 'main:factory',
          sig_uri: 's3://aura-content/tenants/' + tenant + '/bundles/agent/demo/1/sig',
          checksum: streamChecksum,
          bundle_uri: bundleUri,
        },
      }),
      recall: async () => ({ items: [] }),
      mcpTool: async () => ({ ok: true }),
      publishStream: async (_runId, frame) => {
        streamFrames.push(frame);
      },
      objectFetch: async () => ({ status: 200, body: streamBytes }),
      objectEndpoint: 'http://rustfs.aura.svc.cluster.local:9000',
      objectRegion: 'us-east-1',
      objectAccessKeyId: 'lab-access',
      objectSecretAccessKey: 'lab-secret-not-for-logs',
      bundleCache: createBundleCache(),
    },
  );
  const tokenTexts = streamFrames
    .filter((f) => f.type === 'token' || f.type === 'TEXT_MESSAGE_CONTENT')
    .map((f) => f.text || f.delta);
  assert.deepStrictEqual(tokenTexts, ['ack:hi']);
  assert.strictEqual(streamFrames[streamFrames.length - 1].type, 'RUN_FINISHED');

  let platformFetches = 0;
  const platform = await invokeOnce(
    {
      run_id: '019a0000-0000-7000-8000-0000000000b3',
      agent: 'demo',
      version: '1.0.0',
      stream: false,
      input: { text: 'ping' },
      principal: { id: 'user-1', tenant_id: tenant },
    },
    {
      llmGatewayBaseUrl: null,
      resolve: async () => ({
        runtime: 'nodejs',
        cfg: {},
        source: { entrypoint: 'aura:createAgent' },
      }),
      recall: async () => ({ items: [] }),
      publishStream: async () => {},
      mcpTool: async () => ({ ok: true }),
      objectFetch: async () => {
        platformFetches += 1;
        return { status: 200, body: bytes };
      },
    },
  );
  assert.strictEqual(platform.type, 'agent.invoke.done');
  assert.strictEqual(typeof platform.payload.output.text, 'string');
  assert.strictEqual(platformFetches, 0);

  // Spans (agent-observability-phoenix.md §2): agent span under the caller's traceparent, one
  // tool span per MCP call whose traceparent goes to mcp_invoke, the turn's LLM calls carry the
  // agent span's traceparent, and agent_invoke makes no LLM span of its own.
  {
    const spans = [];
    let flushes = 0;
    const tracer = {
      flush: () => {
        flushes += 1;
      },
      startSpan(name, o = {}) {
        const id = (spans.length + 1).toString(16).padStart(16, '0');
        const s = { name, parent: o.parent, attributes: { ...o.attributes }, status: null, ended: false };
        s.traceparent = () => `00-${'a'.repeat(32)}-${id}-01`;
        s.setAttributes = (a) => Object.assign(s.attributes, a) && s;
        s.setOk = () => ((s.status = s.status || 'ok'), s);
        s.setError = (e) => ((s.status = `error:${e && e.message}`), s);
        s.end = () => {
          s.ended = true;
        };
        spans.push(s);
        return s;
      },
    };
    const callerTp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const mcpMeta = [];
    let turnCtx = null;
    const out = await invokeOnce(
      {
        run_id: '019a0000-0000-7000-8000-0000000000c1',
        agent: 'demo',
        version: '1.0.0',
        session_id: 'sess-t',
        stream: false,
        input: { text: 'ping' },
        principal: { id: 'user-1', tenant_id: tenant },
      },
      {
        tracer,
        traceparent: callerTp,
        resolve: async () => ({ runtime: 'nodejs', cfg: {}, source: {} }),
        recall: async () => ({ items: [] }),
        mcpTool: async (req, meta) => {
          mcpMeta.push(meta);
          return { ok: true, result: { tool: req.tool } };
        },
        runTurn: async (ctx) => {
          turnCtx = ctx;
          await ctx.mcpTool({ server: 'demo-mcp', tool: 'echo', arguments: {} });
          return { text: 'ok' };
        },
      },
    );
    assert.strictEqual(out.type, 'agent.invoke.done');
    const [agent, tool, ...rest] = spans;
    assert.strictEqual(rest.length, 0, 'no LLM span in agent_invoke');
    assert.strictEqual(agent.name, 'agent.invoke');
    assert.strictEqual(agent.parent, callerTp);
    assert.strictEqual(agent.attributes['aura.tenant_id'], tenant);
    assert.strictEqual(agent.attributes['aura.run_id'], '019a0000-0000-7000-8000-0000000000c1');
    assert.strictEqual(agent.attributes['session.id'], 'sess-t');
    assert.strictEqual(agent.attributes['openinference.span.kind'], 'AGENT');
    assert.strictEqual(agent.status, 'ok');
    assert.strictEqual(tool.parent, agent.traceparent());
    assert.strictEqual(tool.attributes['openinference.span.kind'], 'TOOL');
    assert.strictEqual(tool.attributes['aura.mcp.tool'], 'echo');
    assert.strictEqual(tool.attributes['aura.tenant_id'], tenant);
    assert.ok(agent.ended && tool.ended);
    assert.deepStrictEqual(mcpMeta, [{ traceparent: tool.traceparent(), timeoutMs: 27000 }]);
    assert.strictEqual(turnCtx.traceparent, agent.traceparent());
    assert.strictEqual(flushes, 1);

    // HTTP entry: x-aura-traceparent wins over the traceparent the Fission Router rewrote.
    spans.length = 0;
    const routerTp = '00-0af7651916cd43dd8448eb211c80319c-1111111111111111-01';
    await handler({
      request: {
        body: JSON.stringify({
          run_id: '019a0000-0000-7000-8000-0000000000c3',
          agent: 'demo',
          version: '1.0.0',
          stream: false,
          input: { text: 'ping' },
          principal: { id: 'user-1', tenant_id: tenant },
        }),
        headers: { traceparent: routerTp, 'x-aura-traceparent': callerTp },
      },
      tracer,
      resolve: async () => ({ runtime: 'nodejs', cfg: {}, source: {} }),
      recall: async () => ({ items: [] }),
      mcpTool: async () => ({ ok: true }),
      publishStream: async () => {},
      runTurn: async () => ({ text: 'ok' }),
    });
    assert.strictEqual(spans[0].name, 'agent.invoke');
    assert.strictEqual(spans[0].parent, callerTp);

    // A failing turn ends the agent span as an error; without a tracer the caller's header is passed on.
    spans.length = 0;
    await assert.rejects(
      invokeOnce(
        { run_id: 'r-err', agent: 'demo', version: '1.0.0', stream: false, input: {}, principal: { id: 'u', tenant_id: tenant } },
        {
          tracer,
          resolve: async () => ({ runtime: 'nodejs', cfg: {}, source: {} }),
          recall: async () => ({ items: [] }),
          runTurn: async () => {
            throw new Error('boom');
          },
        },
      ),
      /boom/,
    );
    assert.strictEqual(spans[0].status, 'error:boom');
    assert.ok(spans[0].ended);
    let untracedCtx = null;
    await invokeOnce(
      { run_id: 'r-nt', agent: 'demo', version: '1.0.0', stream: false, input: {}, principal: { id: 'u', tenant_id: tenant } },
      {
        traceparent: callerTp,
        resolve: async () => ({ runtime: 'nodejs', cfg: {}, source: {} }),
        recall: async () => ({ items: [] }),
        runTurn: async (ctx) => {
          untracedCtx = ctx;
          return { text: 'ok' };
        },
      },
    );
    assert.strictEqual(untracedCtx.traceparent, callerTp);
    assert.strictEqual(untracedCtx.capture_content, false, 'capture off unless resolve opts in');

    // Tenant content-capture opt-in rides the resolve response into the turn (§4); true only.
    let capCtx = null;
    await invokeOnce(
      { run_id: 'r-cap', agent: 'demo', version: '1.0.0', stream: false, input: {}, principal: { id: 'u', tenant_id: tenant } },
      {
        resolve: async () => ({ runtime: 'nodejs', cfg: {}, source: {}, capture_content: true }),
        recall: async () => ({ items: [] }),
        runTurn: async (ctx) => {
          capCtx = ctx;
          return { text: 'ok' };
        },
      },
    );
    assert.strictEqual(capCtx.capture_content, true);
  }

  {
    const evalCaptures = [];
    const evalDone = await invokeOnce(
      {
        run_id: '019a0000-0000-7000-8000-0000000000ee',
        agent: 'demo',
        version: '1.0.0',
        session_id: 'eval-sess',
        stream: true,
        input: { text: 'eval ping' },
        principal: { id: 'aura-eval', tenant_id: '11111111-1111-1111-1111-111111111111' },
      },
      {
        llmGatewayBaseUrl: null,
        resolve: async () => ({ type: 'control.resolve.done', cfg: {}, source: { entrypoint: 'aura:createAgent' } }),
        recall: async () => ({ items: [] }),
        publishStream: async () => {},
        publishCapture: async (envelope) => {
          evalCaptures.push(envelope);
        },
        runTurn: async () => ({ text: 'eval ok' }),
      },
    );
    assert.strictEqual(evalDone.type, 'agent.invoke.done');
    assert.strictEqual(evalCaptures.length, 0, 'eval turns must not publish memory.capture');
  }

  {
    const ephCaptures = [];
    const ephDone = await invokeOnce(
      {
        run_id: '019a0000-0000-7000-8000-0000000000ef',
        agent: 'draft-agent',
        version: '0.0.1-test',
        session_id: 'sess-ephemeral-test',
        stream: true,
        input: { text: 'builder ping', messages: [{ role: 'user', content: 'builder ping' }] },
        principal: { id: 'user-1', tenant_id: '11111111-1111-1111-1111-111111111111' },
      },
      {
        llmGatewayBaseUrl: null,
        resolve: async () => ({
          type: 'control.resolve.done',
          cfg: {},
          source: { entrypoint: 'aura:createAgent', ephemeral: true },
        }),
        recall: async () => ({ items: [] }),
        publishStream: async () => {},
        publishCapture: async (envelope) => {
          ephCaptures.push(envelope);
        },
        runTurn: async () => ({ text: 'eph ok' }),
      },
    );
    assert.strictEqual(ephDone.type, 'agent.invoke.done');
    assert.strictEqual(ephCaptures.length, 0, 'ephemeral builder-test turns must not publish memory.capture');
  }

  {
    const pubCaptures = [];
    const pubDone = await invokeOnce(
      {
        run_id: '019a0000-0000-7000-8000-0000000000f0',
        agent: 'draft-agent',
        version: '0.0.1-test',
        session_id: 'sess-published-main',
        stream: true,
        input: { text: 'main ping' },
        principal: { id: 'user-1', tenant_id: '11111111-1111-1111-1111-111111111111' },
      },
      {
        llmGatewayBaseUrl: null,
        resolve: async () => ({
          type: 'control.resolve.done',
          cfg: {},
          source: { entrypoint: 'aura:createAgent', ephemeral: false },
        }),
        recall: async () => ({ items: [] }),
        publishStream: async () => {},
        publishCapture: async (envelope) => {
          pubCaptures.push(envelope);
        },
        runTurn: async () => ({ text: 'main ok' }),
      },
    );
    assert.strictEqual(pubDone.type, 'agent.invoke.done');
    assert.strictEqual(pubCaptures.length, 1, 'published main-chat turns still capture');
  }

  console.log('handler.selftest: PASS');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
