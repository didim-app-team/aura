'use strict';

// Trace context rides NATS headers only (agent-observability-phoenix.md §2): mcp RPC + span export.
const assert = require('assert');
const { createNatsDeps } = require('./nats-deps');

const TP = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

function fakeNc() {
  const calls = { request: [], publish: [] };
  return {
    calls,
    async request(subject, data, opts) {
      calls.request.push({ subject, data: Buffer.from(data).toString('utf8'), opts });
      return { data: Buffer.from('{"ok":true}') };
    },
    publish(subject, data, opts) {
      calls.publish.push({ subject, data, opts });
    },
  };
}

const makeHeaders = () => {
  const m = new Map();
  return { set: (k, v) => m.set(k, v), get: (k) => m.get(k) };
};

async function main() {
  const nc = fakeNc();
  const n = await createNatsDeps({ nc, headers: makeHeaders });

  await n.mcpTool({ server: 's', tool: 't' }, { traceparent: TP });
  const call = nc.calls.request[0];
  assert.strictEqual(call.subject, 'aura.rpc.mcp.tool');
  assert.strictEqual(call.opts.headers.get('traceparent'), TP);
  assert.ok(!call.data.includes('traceparent'), 'not in the payload');

  await n.mcpTool({ server: 's', tool: 't' });
  assert.strictEqual(nc.calls.request[1].opts.headers, undefined);

  n.publishSpans('aura.otel.traces', Buffer.from([1, 2]), { 'x-project-name': 't1' });
  const pub = nc.calls.publish[0];
  assert.strictEqual(pub.subject, 'aura.otel.traces');
  assert.strictEqual(pub.opts.headers.get('x-project-name'), 't1');

  console.log('nats-deps.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
