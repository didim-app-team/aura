'use strict';

const assert = require('assert');
const { createQuotaRpc, RPC_GATEWAY_QUOTA } = require('./quota-rpc');

async function main() {
  assert.strictEqual(RPC_GATEWAY_QUOTA, 'aura.rpc.gateway.quota');

  const calls = [];
  const nc = {
    async request(subject, data, opts) {
      calls.push({ subject, data: Buffer.from(data).toString('utf8'), opts });
      return {
        data: Buffer.from(
          JSON.stringify({
            tenant_id: 't1',
            present: false,
            tokens: 30,
            inflight: 0,
            run_count: 0,
            limits: { ratePerSec: 10, burst: 30, maxInflight: 20 },
          })
        ),
      };
    },
  };

  const quotaRpc = createQuotaRpc({ nc, timeoutMs: 1234 });
  const out = await quotaRpc({ op: 'get', tenant_id: 't1' });
  assert.strictEqual(out.tenant_id, 't1');
  assert.strictEqual(out.present, false);
  assert.strictEqual(calls[0].subject, RPC_GATEWAY_QUOTA);
  assert.strictEqual(calls[0].opts.timeout, 1234);
  assert.ok(JSON.parse(calls[0].data).op === 'get');

  const ncFail = {
    async request() {
      throw new Error('timeout');
    },
  };
  const failRpc = createQuotaRpc({ nc: ncFail });
  const err = await failRpc({ op: 'reset', tenant_id: 't1' });
  assert.strictEqual(err.status, 503);
  assert.strictEqual(err.body.error, 'quota_rpc_failed');

  // eslint-disable-next-line no-console
  console.log('quota-rpc.selftest: PASS');
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
