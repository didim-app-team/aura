'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  validateMcpRequest,
  invokeToolOnce,
  handleTask,
  handleRpc,
} = require('./handler');

async function main() {
  const src = fs.readFileSync(path.join(__dirname, 'handler.js'), 'utf8');
  assert.ok(!/\brequire\(['"]pg['"]\)/.test(src), 'handler must not require pg');
  assert.ok(!/set_config/.test(src), 'handler must not call set_config');
  assert.ok(!/AURA_DATABASE_HOST/.test(src), 'handler must not reference AURA_DATABASE_HOST');
  assert.ok(!/\.query\s*\(/.test(src), 'handler must not call .query(');
  assert.ok(
    src.includes('aura.rpc.mcp.tool') || src.includes('mcp.tool'),
    'handler must mention mcp.tool contract',
  );
  assert.ok(src.includes('mcp.invoke.done'), 'handler must emit mcp.invoke.done');
  assert.ok(src.includes('mcp.tool.done'), 'handler must emit mcp.tool.done');
  assert.ok(
    src.includes('buildFactory') || src.includes('streamable_http'),
    'handler must wire factory / streamable HTTP',
  );

  const base = {
    server: 'demo-mcp',
    version: '1.0.0',
    tool: 'echo',
    arguments: { x: 1 },
    principal: {
      id: 'user-1',
      tenant_id: '11111111-1111-1111-1111-111111111111',
    },
  };

  // action=list does not require tool
  assert.strictEqual(
    validateMcpRequest({
      action: 'list',
      server: 'demo-mcp',
      version: '1.0.0',
      principal: base.principal,
    }).ok,
    true,
  );

  assert.strictEqual(validateMcpRequest(base).ok, true);
  assert.strictEqual(validateMcpRequest({ ...base, server: '' }).ok, false);
  assert.strictEqual(validateMcpRequest({ ...base, tool: null }).ok, false);
  assert.strictEqual(
    validateMcpRequest({ ...base, principal: { id: 'u' } }).ok,
    false,
  );
  assert.strictEqual(
    validateMcpRequest({ ...base, bundle: {} }).ok,
    false,
    'identifiers only — reject bundle',
  );
  assert.strictEqual(
    validateMcpRequest({ ...base, secrets: { k: 'v' } }).ok,
    false,
    'identifiers only — reject secrets',
  );
  assert.strictEqual(
    validateMcpRequest({ ...base, cfg: {} }).ok,
    false,
    'identifiers only — reject cfg',
  );

  let resolveCalls = 0;
  const deps = {
    resolve: async (req) => {
      resolveCalls += 1;
      assert.strictEqual(req.kind, 'mcp');
      assert.strictEqual(req.name, 'demo-mcp');
      assert.strictEqual(req.version, '1.0.0');
      assert.strictEqual(req.tenant_id, base.principal.tenant_id);
      return {
        type: 'control.resolve.done',
        cfg: { mode: 'stub' },
        secrets_ref: 'secret://demo',
        source: { name: req.name, version: req.version },
      };
    },
    runTool: async (ctx) => {
      assert.strictEqual(ctx.tool, 'echo');
      assert.deepStrictEqual(ctx.arguments, { x: 1 });
      // Scaffold factories read ctx.input — same alias as the Python handler.
      assert.deepStrictEqual(ctx.input, { x: 1 });
      assert.ok(ctx.cfg && ctx.cfg.mode === 'stub');
      assert.strictEqual(ctx.secrets_ref, 'secret://demo');
      return { echo: ctx.arguments, ok: true };
    },
  };

  const toolOut = await invokeToolOnce(base, deps);
  assert.strictEqual(resolveCalls, 1);
  assert.strictEqual(toolOut.ok, true);
  assert.deepStrictEqual(toolOut.result.echo, { x: 1 });

  const listOut = await invokeToolOnce(
    {
      action: 'list',
      server: 'demo-mcp',
      version: '1.0.0',
      principal: base.principal,
    },
    {
      resolve: deps.resolve,
      listTools: async () => ({
        ok: true,
        tools: [{ name: 'echo', description: 'Echo', inputSchema: {} }],
      }),
    },
  );
  assert.strictEqual(listOut.action, 'list');
  assert.strictEqual(listOut.tools[0].name, 'echo');

  let httpFetchCalls = 0;
  const httpDeps = {
    resolve: async () => ({
      cfg: {
        transport: 'streamable_http',
        mcp_endpoint: 'https://mcp.test/v1',
        mcp_session_id: 'sid-1',
      },
      secrets_ref: null,
    }),
    fetchImpl: async (url, init) => {
      httpFetchCalls += 1;
      assert.strictEqual(url, 'https://mcp.test/v1');
      assert.strictEqual(init.method, 'POST');
      assert.strictEqual(init.headers['Mcp-Session-Id'], 'sid-1');
      const body = JSON.parse(init.body);
      assert.strictEqual(body.method, 'tools/call');
      return {
        headers: { get: () => 'application/json' },
        text: async () =>
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [] },
          }),
      };
    },
  };
  const httpOut = await invokeToolOnce(base, httpDeps);
  assert.strictEqual(httpFetchCalls, 1);
  assert.strictEqual(httpOut.ok, true);
  assert.deepStrictEqual(httpOut.result.content, []);
  assert.strictEqual(httpOut.result.mode, 'streamable_http');

  // plaintext secrets from resolve must be rejected
  await assert.rejects(
    () =>
      invokeToolOnce(base, {
        resolve: async () => ({
          cfg: {},
          secrets: { api_key: 'plain' },
          secrets_ref: null,
        }),
      }),
    /secrets_plaintext_forbidden/,
  );

  // --- async task path ---
  const taskRes = await handleTask(
    { ...base, id: '019a0000-0000-7000-8000-0000000000m1' },
    deps,
  );
  assert.strictEqual(taskRes.status, 200);
  const taskBody = JSON.parse(taskRes.body);
  assert.strictEqual(taskBody.type, 'mcp.invoke.done');
  assert.strictEqual(taskBody.tenant_id, base.principal.tenant_id);
  assert.strictEqual(taskBody.id, '019a0000-0000-7000-8000-0000000000m1');
  assert.ok(taskBody.occurred_at);
  assert.strictEqual(taskBody.payload.server, 'demo-mcp');
  assert.strictEqual(taskBody.payload.tool, 'echo');
  assert.strictEqual(taskBody.payload.version, '1.0.0');
  assert.ok(taskBody.payload.result);
  assert.strictEqual(taskBody.content_ref, null);

  const badTask = await handleTask({ server: 'x' }, deps);
  assert.ok(badTask.status >= 400);
  const badTaskBody = JSON.parse(badTask.body);
  assert.strictEqual(badTaskBody.type, 'mcp.invoke.error');

  // --- sync RPC path ---
  const rpcRes = await handleRpc(base, deps);
  assert.strictEqual(rpcRes.status, 200);
  const rpcBody = JSON.parse(rpcRes.body);
  assert.strictEqual(rpcBody.type, 'mcp.tool.done');
  assert.strictEqual(rpcBody.ok, true);
  assert.strictEqual(rpcBody.server, 'demo-mcp');
  assert.strictEqual(rpcBody.tool, 'echo');
  assert.strictEqual(rpcBody.version, '1.0.0');
  assert.ok(rpcBody.result);

  const badRpc = await handleRpc({ tool: 'echo' }, deps);
  assert.ok(badRpc.status >= 400);
  const badRpcBody = JSON.parse(badRpc.body);
  assert.strictEqual(badRpcBody.type, 'mcp.tool.error');
  assert.strictEqual(badRpcBody.ok, false);

  // Fission HTTP entry (task) via module.exports default
  const handler = require('./handler');
  const httpTask = await handler({
    request: { body: JSON.stringify({ ...base, id: 'id-http-1' }) },
    resolve: deps.resolve,
    runTool: deps.runTool,
  });
  assert.strictEqual(httpTask.status, 200);
  assert.strictEqual(JSON.parse(httpTask.body).type, 'mcp.invoke.done');

  const httpRpc = await handler({
    request: {
      body: JSON.stringify(base),
      headers: { 'x-aura-rpc': 'aura.rpc.mcp.tool' },
    },
    resolve: deps.resolve,
    runTool: deps.runTool,
  });
  assert.strictEqual(httpRpc.status, 200);
  assert.strictEqual(JSON.parse(httpRpc.body).type, 'mcp.tool.done');

  // Span under the caller's traceparent (rpc-bridge HTTP header · agent-observability-phoenix.md §2).
  {
    const spans = [];
    let flushes = 0;
    const tracer = {
      flush: () => {
        flushes += 1;
      },
      startSpan(name, o = {}) {
        const s = { name, parent: o.parent, attributes: { ...o.attributes }, status: null, ended: false };
        s.setOk = () => ((s.status = s.status || 'ok'), s);
        s.setError = (e) => ((s.status = `error:${e && e.message}`), s);
        s.end = () => {
          s.ended = true;
        };
        spans.push(s);
        return s;
      },
    };
    const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
    const traced = await handler({
      request: {
        body: JSON.stringify(base),
        headers: {
          'x-aura-rpc': 'aura.rpc.mcp.tool',
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-1111111111111111-01',
          'x-aura-traceparent': tp,
        },
      },
      resolve: deps.resolve,
      runTool: deps.runTool,
      tracer,
    });
    assert.strictEqual(traced.status, 200);
    assert.strictEqual(spans.length, 1);
    assert.strictEqual(spans[0].name, 'mcp.invoke');
    assert.strictEqual(spans[0].parent, tp);
    assert.strictEqual(spans[0].attributes['aura.tenant_id'], base.principal.tenant_id);
    assert.strictEqual(spans[0].attributes['aura.mcp.server'], 'demo-mcp');
    assert.strictEqual(spans[0].attributes['aura.mcp.tool'], 'echo');
    assert.strictEqual(spans[0].status, 'ok');
    assert.ok(spans[0].ended);
    assert.strictEqual(flushes, 1);

    await handleTask(base, { ...deps, tracer, runTool: async () => ({ ok: false, error: 'nope' }) });
    assert.strictEqual(spans[1].status, 'error:nope');
    assert.strictEqual(spans[1].parent, undefined);
  }

  await assert.rejects(
    () =>
      invokeToolOnce(base, {
        resolve: async () => ({
          type: 'control.resolve.done',
          cfg: {},
          source: { name: 'demo-mcp', version: '1.0.0' },
          secrets_ref: null,
        }),
      }),
    /mcp_backend_missing/,
  );

  const bundleFx = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../testdata/mcp_bundle.json'), 'utf8'),
  );
  const bundleBytes = Buffer.from(bundleFx.js, 'utf8');
  const bundleChecksum =
    'sha256:' + crypto.createHash('sha256').update(bundleBytes).digest('hex');
  const bundleSource = {
    entrypoint: bundleFx.entrypoint,
    sig_uri: bundleFx.sig_uri,
    checksum: bundleChecksum,
    bundle_uri: 's3://aura-content/tenants/t/bundles/mcp/demo/1/mod.js',
  };
  const bundleDeps = {
    resolve: async () => ({
      type: 'control.resolve.done',
      cfg: { flag: true },
      secrets_ref: 'secret://demo',
      source: bundleSource,
    }),
    loadBundle: async () => bundleBytes,
  };
  const bundledList = await invokeToolOnce(
    { action: 'list', server: 'demo-mcp', version: '1.0.0', principal: base.principal },
    bundleDeps,
  );
  assert.strictEqual(bundledList.tools[0].name, 'bundled');
  const bundledCall = await invokeToolOnce(base, bundleDeps);
  assert.strictEqual(bundledCall.result.bundled, true);
  assert.strictEqual(bundledCall.result.tool, 'echo');
  assert.strictEqual(bundledCall.result.secrets_ref, 'secret://demo');
  assert.strictEqual(bundledCall.result.cfg_flag, true);

  const k8sDeps = {
    resolve: async () => ({
      type: 'control.resolve.done',
      cfg: { flag: true },
      secrets_ref: 'k8s:secret/aura-naver-search',
      source: bundleSource,
    }),
    loadBundle: async () => bundleBytes,
    resolveSecrets: (ref) => {
      assert.strictEqual(ref, 'k8s:secret/aura-naver-search');
      return { client_id: 'id-lab', client_secret: 'sec-lab' };
    },
  };
  const k8sCall = await invokeToolOnce(base, k8sDeps);
  assert.deepStrictEqual(k8sCall.result.secrets_ref, {
    client_id: 'id-lab',
    client_secret: 'sec-lab',
  });

  await assert.rejects(
    () =>
      invokeToolOnce(base, {
        resolve: async () => ({
          cfg: {},
          secrets_ref: null,
          source: { ...bundleSource, checksum: 'sha256:00' },
        }),
        loadBundle: async () => bundleBytes,
      }),
    /bundle_checksum_mismatch/,
  );
  await assert.rejects(
    () =>
      invokeToolOnce(base, {
        resolve: async () => ({
          cfg: {},
          secrets_ref: null,
          source: { entrypoint: bundleFx.entrypoint, checksum: bundleChecksum },
        }),
        loadBundle: async () => bundleBytes,
      }),
    /bundle_untrusted/,
  );

  const tenant = base.principal.tenant_id;
  const cacheUri = `s3://aura-content/tenants/${tenant}/bundles/mcp/demo/1/mod.js`;
  const cacheSource = { ...bundleSource, bundle_uri: cacheUri };
  const { createBundleCache } = require('../../object-store/bundle-cache');
  let objectFetches = 0;
  const cacheDeps = {
    objectFetch: async () => {
      objectFetches += 1;
      return { status: 200, body: bundleBytes };
    },
    objectEndpoint: 'http://rustfs.aura.svc.cluster.local:9000',
    objectRegion: 'us-east-1',
    objectAccessKeyId: 'lab-access',
    objectSecretAccessKey: 'lab-secret-not-for-logs',
    bundleCache: createBundleCache(),
  };
  const listedA = await invokeToolOnce(
    { action: 'list', server: 'demo-mcp', version: '1.0.0', principal: base.principal },
    {
      ...cacheDeps,
      resolve: async () => ({
        cfg: { flag: 'a' },
        secrets_ref: 'secret://demo',
        source: cacheSource,
      }),
    },
  );
  const listedB = await invokeToolOnce(
    { action: 'list', server: 'demo-mcp', version: '1.0.0', principal: base.principal },
    {
      ...cacheDeps,
      resolve: async () => ({
        cfg: { flag: 'b' },
        secrets_ref: 'secret://demo',
        source: cacheSource,
      }),
    },
  );
  assert.strictEqual(listedA.tools[0].name, 'bundled');
  assert.strictEqual(objectFetches, 1);
  const callB = await invokeToolOnce(base, {
    ...cacheDeps,
    resolve: async () => ({
      cfg: { flag: 'b' },
      secrets_ref: 'secret://demo',
      source: cacheSource,
    }),
  });
  assert.strictEqual(callB.result.cfg_flag, 'b');
  assert.strictEqual(objectFetches, 1);

  // Bundle inputs + overlay_id forwarding (bundle-inputs-user-secrets.md §9.2).
  const seenResolveReqs = [];
  const inputsResolved = {
    type: 'control.resolve.done',
    cfg: { flag: 'overlay-flag' },
    secrets_ref: 'k8s:secret/legacy-should-be-ignored',
    source: bundleSource,
    inputs: [
      { name: 'flag', type: 'string', required: true, user_editable: true },
      { name: 'token', type: 'string', secret: true, required: true, user_editable: true },
    ],
    secret_refs: { token: 'k8s:secret/aura-mcp-secrets/aus-me#value' },
  };
  const store = {
    'aura-mcp-secrets/admin': { token: 'admin-token' },
    'aura-mcp-secrets/aus-me': { value: 'my-token' },
  };
  const inputsReader = {
    async read(ns, name) {
      const hit = store[`${ns}/${name}`];
      if (!hit) {
        const e = new Error('secrets_unresolved');
        e.code = 'secrets_unresolved';
        throw e;
      }
      return hit;
    },
  };
  const inputsCall = await invokeToolOnce(
    { ...base, overlay_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' },
    {
      resolve: async (r) => {
        seenResolveReqs.push(r);
        return inputsResolved;
      },
      loadBundle: async () => bundleBytes,
      inputsReader,
      resolveSecrets: () => {
        throw new Error('legacy secrets_ref must not be read when inputs exist');
      },
    }
  );
  assert.strictEqual(seenResolveReqs[0].overlay_id, 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert.deepStrictEqual(inputsCall.result.secrets_ref, { token: 'my-token' });
  assert.strictEqual(inputsCall.result.cfg_flag, 'overlay-flag');

  await assert.rejects(
    () =>
      invokeToolOnce(base, {
        resolve: async () => ({ ...inputsResolved, cfg: {}, secret_refs: {} }),
        loadBundle: async () => bundleBytes,
        inputsReader,
      }),
    (err) =>
      err.message === 'inputs_required' &&
      err.status === 422 &&
      JSON.stringify(err.inputs) === JSON.stringify(['flag', 'token']),
  );

  const rpcErr = await handleRpc(base, {
    resolve: async () => ({
      ...inputsResolved,
      secret_refs: { token: 'k8s:secret/aura-mcp-secrets/aus-gone#value' },
    }),
    loadBundle: async () => bundleBytes,
    inputsReader,
  });
  const inputsRpcBody = JSON.parse(rpcErr.body);
  assert.strictEqual(rpcErr.status, 422);
  assert.strictEqual(inputsRpcBody.error, "secrets_personal_unresolved");
  assert.deepStrictEqual(inputsRpcBody.inputs, ["token"]);

  const taskErr = await handleTask(base, {
    resolve: async () => ({ ...inputsResolved, cfg: {}, secret_refs: {} }),
    loadBundle: async () => bundleBytes,
    inputsReader,
  });
  assert.deepStrictEqual(JSON.parse(taskErr.body).inputs, ['flag', 'token']);

  console.log('mcp-invoke handler.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
