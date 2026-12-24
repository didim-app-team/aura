'use strict';

/**
 * Tool approval end to end on one machine: the real Gateway binary, NATS JetStream, Postgres, the
 * agent/mcp Function handlers and the audit consumer. Only the Fission router and svc-control's
 * resolve RPC are stood in for. Run by deploy/scripts/smoke-hitl-approval-e2e.sh.
 *
 * HITL_ENFORCE=shadow: nothing is blocked or asked, and every call that `on` would stop is recorded once.
 *
 * Env: NATS_URL · AURA_GATEWAY_BIN · PG* (a database with the control DDL) · HITL_RUNTIME=nodejs|python
 */

const assert = require('assert');
const crypto = require('crypto');
const { spawn } = require('child_process');
const net = require('net');
const path = require('path');
const { connect, AckPolicy } = require('nats');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '..', '..', '..');
const RUNTIME = process.env.HITL_RUNTIME || 'nodejs';
const TENANT = crypto.randomUUID();
const OWNER = 'user-1';
const HMAC_SECRET = crypto.randomBytes(16).toString('hex');
const children = [];

/** What aura-auth hands out at login (crates/aura-principal). */
function userToken(principal) {
  const claims = { tenant_id: TENANT, principal_id: principal, exp: Math.floor(Date.now() / 1000) + 600 };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', HMAC_SECRET).update(body).digest('hex')}`;
}

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
process.env.AURA_HITL_ENFORCE = process.env.HITL_ENFORCE || 'on';
process.env.AURA_HITL_PUBLIC_KEYS = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');

const { loadToolPolicies, putToolPolicy } = require(path.join(ROOT, 'services/control/tool-policies'));
const { runHitlAudit } = require(path.join(ROOT, 'services/control/hitl-audit'));

const json = (o) => Buffer.from(JSON.stringify(o));
const parse = (m) => JSON.parse(Buffer.from(m.data).toString('utf8'));
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
async function until(what, fn) {
  for (let i = 0; i < 100; i += 1) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function start(cmd, args, env) {
  const c = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  children.push(c);
  return c;
}

/** Stand-in for the router: tasks and tool calls go to the handlers the Functions run. */
async function nodeWorker(nc, ran) {
  const agent = require(path.join(ROOT, 'services/agent-invoke/nodejs/handler'));
  const mcp = require(path.join(ROOT, 'services/mcp-invoke/nodejs/handler'));
  const tasks = await nc.jetstream().consumers.get('AURA_TASKS', 'e2e');
  (async () => {
    for await (const m of await tasks.consume()) {
      m.ack();
      const task = parse(m);
      agent({ request: { body: task }, createAgent: () => ({ invoke: async () => ({ content: 'ok' }) }) }).then(
        (r) => r.status >= 400 && console.error('agent:', r.body),
      );
    }
  })();
  nc.subscribe('aura.rpc.mcp.tool', {
    callback: async (_e, m) => {
      const out = await mcp({
        request: { headers: { 'x-aura-rpc': 'aura.rpc.mcp.tool' }, body: parse(m) },
        listTools: async () => ({ tools: TOOLS }),
        runTool: async (c) => {
          ran.push(c.arguments);
          return { sent: c.arguments.to };
        },
      });
      m.respond(Buffer.from(out.body));
    },
  });
}

const TOOLS = ['send', 'drop', 'read'].map((name) => ({
  name,
  inputSchema: { type: 'object', properties: { to: { type: 'string' } }, required: ['to'] },
}));

async function main() {
  const pool = new Pool({ max: 1 });
  const pg = await pool.connect();
  const policy = (tool, mode, extra) => putToolPolicy(pg, TENANT, 'ops', { server: 'mail', tool, mode, risk: 'high', ...extra });
  assert.strictEqual((await policy('send', 'required', { timeout_s: 10 })).status, 200);
  assert.strictEqual((await policy('drop', 'deny')).status, 200);

  const servers = process.env.NATS_URL;
  const nc = await connect({ servers });
  const jsm = await nc.jetstreamManager();
  await jsm.streams.add({ name: 'AURA_TASKS', subjects: ['aura.tasks.>'], retention: 'workqueue' });
  await jsm.streams.add({ name: 'AURA_EVENTS', subjects: ['aura.events.>'] });
  await jsm.consumers.add('AURA_TASKS', { durable_name: 'e2e', ack_policy: AckPolicy.Explicit, filter_subject: 'aura.tasks.agent.invoke' });
  runHitlAudit({ connect: () => connect({ servers }), pool: new Pool({ max: 1 }), retryMs: 500 });

  let pgLock = Promise.resolve();
  nc.subscribe('aura.rpc.control.resolve', {
    callback: async (_e, m) => {
      const r = parse(m);
      const out = { type: 'control.resolve.done', runtime: RUNTIME, cfg: {}, source: {} };
      if (r.kind === 'agent') out.cfg = { tools: [{ server: 'mail', version: '1' }] };
      else {
        pgLock = pgLock.then(() => loadToolPolicies(pg, r.tenant_id, r.name, r.version));
        out.tool_policies = await pgLock;
      }
      m.respond(json(out));
    },
  });
  nc.subscribe('aura.rpc.memory.recall', { callback: (_e, m) => m.respond(json({ items: [] })) });

  const ran = [];
  if (RUNTIME === 'python') {
    nc.subscribe('e2e.ran', { callback: (_e, m) => ran.push(parse(m)) });
    start(process.env.HITL_PYTHON || 'python3', [path.join(__dirname, 'worker.py')]);
    await until('python worker', async () => (await nc.request('e2e.ready', '', { timeout: 200 })) && true);
  } else {
    await nodeWorker(nc, ran);
  }

  const port = await freePort();
  start(process.env.AURA_GATEWAY_BIN, [], {
    PORT: String(port),
    AURA_AUTHN_BYPASS: '',
    AURA_HMAC_SECRET: HMAC_SECRET,
    AURA_HITL_SIGNING_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const base = `http://127.0.0.1:${port}`;
  await until('gateway', async () => (await fetch(`${base}/readyz`)).ok);

  // The headers always claim to be the owner: only the token may count.
  const as = (principal) => ({
    'content-type': 'application/json',
    'x-aura-tenant-id': TENANT,
    'x-aura-principal-id': OWNER,
    ...(principal && { authorization: `Bearer ${userToken(principal)}` }),
  });
  const control = async (runId, body, principal = OWNER) => {
    const r = await fetch(`${base}/v1/runs/${runId}/control`, { method: 'POST', headers: as(principal), body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };

  /** One run that calls mail.<tool>; `decide` gets the interrupt once it shows on the stream. */
  async function run(tool, decide) {
    const r = await fetch(`${base}/v1/agent/invoke`, {
      method: 'POST',
      headers: as(OWNER),
      body: JSON.stringify({ agent: 'mailer', version: '1', session_id: 's', stream: true, input: { text: 'hi', tool: { server: 'mail', version: '1', name: tool, arguments: { to: 'a@x' } } } }),
    });
    const body = await r.json();
    assert.ok(body.run_id, JSON.stringify(body));
    const events = [];
    const sse = await fetch(`${base}/v1/runs/${body.run_id}/events`, { headers: as(OWNER) });
    let buf = '';
    for await (const chunk of sse.body) {
      buf += Buffer.from(chunk).toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines.filter((x) => /^data: ?{/.test(x))) {
        const e = JSON.parse(l.slice(5));
        events.push(e);
        if (e.name === 'hitl.request' && decide) await decide(body.run_id, e.value);
      }
      if (events.some((e) => e.type === 'RUN_FINISHED' || e.type === 'RUN_ERROR')) break;
    }
    const last = events.filter((e) => e.type === 'TOOL_CALL_RESULT').at(-1);
    return { runId: body.run_id, result: last && last.content, events, settled: events.find((e) => e.name === 'hitl.resolved') };
  }
  const answer = (v, payload) => ({ type: 'hitl.resume', interrupt_id: v.interrupt_id, payload });
  const rows = async (runId) => {
    await pg.query('BEGIN');
    await pg.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT]);
    const r = await pg.query("SELECT action, actor, detail::text AS detail FROM control_audit WHERE resource_id LIKE $1 ORDER BY at", [`${runId}/%`]);
    await pg.query('COMMIT');
    return r.rows;
  };
  const audited = async (runId, ...want) => {
    const found = await until(`audit ${want}`, async () => {
      const r = await rows(runId);
      return r.length >= want.length && r;
    });
    assert.deepStrictEqual(found.map((x) => x.action).sort(), [...want].sort());
    assert.ok(!found.some((x) => /[ab]@x/.test(x.detail)), 'no argument text in the audit table');
  };
  const principal = { id: OWNER, tenant_id: TENANT };
  const direct = async (over) =>
    parse(await nc.request('aura.rpc.mcp.tool', json({ action: 'call', server: 'mail', version: '1', tool: 'send', arguments: { to: 'a@x' }, principal, run_id: 'direct', tool_call_id: 'c', ...over }), { timeout: 5000 }));

  const step = (name) => console.log(`OK: ${RUNTIME} · ${name}`);

  if (process.env.AURA_HITL_ENFORCE === 'shadow') {
    const events = async () => (await jsm.streams.info('AURA_EVENTS', { subjects_filter: 'aura.events.>' })).state.subjects || {};
    const reports = async () => {
      const seen = await events();
      return (seen['aura.events.agent.hitl.requested'] || 0) + (seen['aura.events.mcp.tool.approval_denied'] || 0);
    };
    const calls = [
      ['read', undefined],
      ['send', null],
      ['drop', 'tool_denied_by_policy'],
    ];
    let want = 0;
    for (const [tool, reason] of calls) {
      const before = ran.length;
      const r = await run(tool);
      assert.deepStrictEqual([ran.length, r.events.some((e) => e.name === 'hitl.request')], [before + 1, false], tool);
      if (reason === undefined) continue;
      want += 1;
      await audited(r.runId, 'hitl.requested');
      const [row] = await rows(r.runId);
      const detail = JSON.parse(row.detail);
      assert.deepStrictEqual([detail.reason ?? null, detail.enforce, detail.tool], [reason, 'shadow', tool]);
    }
    step('shadow: every call runs · what on would stop is recorded with its reason');
    assert.strictEqual((await direct({})).ok, true);
    await audited('direct', 'hitl.bypass_denied');
    // agent_invoke and mcp_invoke both judged the calls of the runs.
    assert.strictEqual(await reports(), want + 1);
    step('shadow: a call past the gate is recorded, also with a run id · one event per call');
    console.log(`hitl-approval e2e (${RUNTIME}, shadow): PASS`);
    return;
  }

  let r = await run('read');
  assert.match(r.result, /a@x/);
  assert.strictEqual(ran.length, 1);
  step('a tool without a policy runs as before');

  r = await run('send', async (runId, v) => {
    assert.strictEqual((await control(runId, answer(v, { decision: 'approve' }), 'intruder')).status, 403);
    assert.strictEqual((await control(runId, answer(v, { decision: 'approve' }), null)).status, 401);
    assert.strictEqual((await control(runId, answer(v, { decision: 'approve' }))).status, 202);
    assert.strictEqual((await control(runId, answer(v, { decision: 'reject' }))).status, 409);
  });
  assert.deepStrictEqual(ran.at(-1), { to: 'a@x' });
  assert.strictEqual(r.settled.value.decision, 'approved');
  await audited(r.runId, 'hitl.requested', 'hitl.approved');
  step('approve runs it once · another user 403 · headers without a token 401 · second answer 409 · audited');

  r = await run('send', async (runId, v) => {
    assert.strictEqual(v.metadata.editable, true);
    assert.strictEqual((await control(runId, answer(v, { decision: 'edit', args: { to: 'b@x' } }))).status, 202);
  });
  assert.deepStrictEqual(ran.at(-1), { to: 'b@x' });
  assert.match(r.result, /edited_by_human/);
  await audited(r.runId, 'hitl.requested', 'hitl.edited');
  step('edit runs the edited arguments and tells the model');

  let count = ran.length;
  r = await run('send', (runId, v) => control(runId, answer(v, { decision: 'reject', comment: 'no' })));
  assert.match(r.result, /rejected_by_human/);
  await audited(r.runId, 'hitl.requested', 'hitl.rejected');
  step('reject does not run it');

  r = await run('send');
  assert.match(r.result, /hitl_timeout/);
  await audited(r.runId, 'hitl.requested', 'hitl.expired');
  step('no answer = refused');

  r = await run('drop');
  assert.ok(!r.events.some((e) => e.name === 'hitl.request'));
  assert.strictEqual((await direct({ tool: 'drop' })).error, 'tool_denied_by_policy');
  assert.strictEqual((await direct({})).error, 'approval_required');
  assert.strictEqual((await direct({ approval: 'x.y' })).error, 'approval_invalid');
  await audited('direct', 'hitl.bypass_denied', 'hitl.bypass_denied', 'hitl.bypass_denied');
  assert.strictEqual(ran.length, count);
  step('deny is not offered · calling the MCP directly is refused and audited');
  console.log(`hitl-approval e2e (${RUNTIME}): PASS`);
}

main()
  .then(() => 0)
  .catch((err) => {
    console.error(err);
    return 1;
  })
  .then((code) => {
    for (const c of children) c.kill();
    process.exit(code);
  });
