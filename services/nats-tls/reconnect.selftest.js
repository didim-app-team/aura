'use strict';

// A NATS outage longer than the client's default patience, on a real nats-server (NATS_SERVER_BIN).
// Attempts are 50ms apart instead of 2s, so the default 10 attempts would be used up after half a second.
const assert = require('assert');
const { spawn } = require('child_process');
const net = require('net');

const bin = process.env.NATS_SERVER_BIN;
if (!bin) {
  assert.ok(!process.env.CI, 'NATS_SERVER_BIN is required in CI');
  console.log('reconnect.selftest: SKIP (NATS_SERVER_BIN not set)');
  process.exit(0);
}

const nats = require('nats');
const connect = (o) => nats.connect({ ...o, reconnectTimeWait: 50, reconnectJitter: 0, reconnectJitterTLS: 0 });
// services/control may have its own copy of the client.
for (const from of [__dirname, `${__dirname}/../control`]) {
  const file = require.resolve('nats', { paths: [from] });
  require(file);
  require.cache[file].exports = { ...nats, connect };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (m) => Buffer.from(m.data).toString();
let server;

async function up(port) {
  server = spawn(bin, ['-a', '127.0.0.1', '-p', String(port)], { stdio: 'ignore' });
  for (let i = 0; i < 100; i += 1) {
    const ok = await new Promise((r) => {
      const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }).on('error', () => r(false));
    });
    if (ok) return;
    await sleep(50);
  }
  throw new Error('nats-server did not start');
}
const down = () => new Promise((r) => { server.once('exit', r); server.kill('SIGKILL'); });

/** Resolves to the error; fails when there is none or it takes longer than `ms`. */
async function refused(call, ms) {
  const t = Date.now();
  const err = await call().then(() => null, (e) => e);
  assert.ok(err && err.message === 'nats_unavailable', `expected nats_unavailable, got ${err && err.message}`);
  assert.ok(Date.now() - t < ms, `took ${Date.now() - t}ms`);
}

async function main() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const url = `nats://127.0.0.1:${port}`;
  process.env.NATS_URL = url;

  const { sharedNatsDeps } = require('../agent-invoke/nodejs/nats-deps');
  const mcpInvoke = require('../mcp-invoke/nodejs/handler');
  const agentInvoke = require('../agent-invoke/nodejs/handler');
  const { natsRequests } = require('../control/admin-entrypoint');
  const agent = sharedNatsDeps(url);
  const mcp = async () => {
    const body = { principal: { tenant_id: 't', id: 'p', scopes: [] }, server: 's', version: '1', tool: 'x', args: {} };
    return JSON.parse((await mcpInvoke({ request: { body, headers: {} } })).body).error;
  };

  // NATS is not there yet. A task must fail and not be answered by a stub.
  const task = { run_id: 'r', session_id: 's', agent: 'a', version: '1', principal: { tenant_id: 't', id: 'p', scopes: [] }, input: { text: 'hi' } };
  const early = await agentInvoke({ request: { body: task, headers: {} } });
  assert.deepStrictEqual([early.status, JSON.parse(early.body).error], [503, 'nats_unavailable']);
  const admin = natsRequests(url); // control-admin starts all the same
  await assert.rejects(admin.request('aura.rpc.gateway.quota', '', { timeout: 1000 }));

  await up(port);
  const other = await connect({ servers: url, maxReconnectAttempts: -1, reconnectTimeWait: 10 });
  const tools = [];
  other.subscribe('aura.rpc.mcp.tool', { callback: (_e, m) => { tools.push(JSON.parse(text(m)).n); m.respond('{"ok":true}'); } });
  other.subscribe('aura.rpc.control.resolve', { callback: (_e, m) => m.respond('{"type":"control.resolve.error","error":"from_nats"}') });
  other.subscribe('aura.rpc.gateway.quota', { callback: (_e, m) => m.respond('quota') });
  await other.flush();
  const works = async (n) => {
    assert.deepStrictEqual(await (await agent()).mcpTool({ n }), { ok: true });
    assert.strictEqual(await mcp(), 'from_nats');
    assert.strictEqual(text(await admin.request('aura.rpc.gateway.quota', '', { timeout: 1000 })), 'quota');
  };
  await works(1);

  // A short outage is waited out.
  await down();
  await sleep(100);
  const waited = (await agent()).mcpTool({ n: 2 });
  await up(port);
  assert.deepStrictEqual(await waited, { ok: true });

  // A long one: a clear error in time, and none of it is sent after all once NATS is back.
  await down();
  await sleep(100);
  const held = await agent();
  await Promise.all([
    refused(() => held.mcpTool({ n: 'late' }), 6000),
    refused(() => held.publishStream('r', {}), 6000),
    refused(() => admin.request('aura.rpc.gateway.quota', '', { timeout: 1000 }), 6000),
    mcp().then((e) => assert.strictEqual(e, 'nats_unavailable')),
  ]);
  await refused(() => held.mcpTool({ n: 'late' }), 100); // no second wait in the same outage
  await up(port);
  await sleep(500);
  await works(3);
  assert.strictEqual(await agent(), held, 'the same connection came back');

  // Closed for good: the next call has a new connection.
  await held.nc.close();
  await admin.close();
  await sleep(10);
  await works(4);
  assert.deepStrictEqual(tools, [1, 2, 3, 4]);

  console.log('reconnect.selftest: PASS');
}

main().then(() => 0, (e) => { console.error(e); return 1; }).then((code) => {
  if (server) server.kill('SIGKILL');
  process.exit(code);
});
