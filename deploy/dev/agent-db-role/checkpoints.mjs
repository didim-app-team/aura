// The real checkpoint store of agent-invoke (Node) against DSN. argv: run id prefix.
import assert from 'node:assert';
import { createRequire } from 'node:module';
const { createCheckpointStore, createPoolerQuery } = createRequire(import.meta.url)(
  '../../../services/agent-invoke/nodejs/checkpoints.js',
);
const q = createPoolerQuery({ connectionString: process.env.DSN });
const store = createCheckpointStore(q);
const tenant = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const row = { tenant_id: tenant, run_id: `${process.argv[2]}-1`, session_id: 's-node', principal_id: 'p1' };
await store.write({ ...row, seq: 1, kind: 'turn', state: { step: 1 }, content_ref: `tenants/${tenant}/refs/kept` });
await store.write({ ...row, seq: 2, kind: 'final', state: { agent: 'a', a2a: { context_id: 'c1' } } });
assert.strictEqual((await store.loadLatest(tenant, row.run_id)).kind, 'final');
assert.strictEqual(await store.loadLatest(other, row.run_id), null);
assert.deepStrictEqual(await store.loadLatestA2aBySession(tenant, 's-node', 'a', 'p1'), { context_id: 'c1' });
// The guards read tables this login cannot read.
await assert.rejects(store.write({ ...row, seq: 3, kind: 'turn', content_ref: `tenants/${tenant}/refs/gone` }), /content_ref_object_deleted/);
await assert.rejects(store.write({ ...row, seq: 3, kind: 'turn', content_ref: `tenants/${other}/refs/x` }), /content_ref_tenant_mismatch/);
await assert.rejects(store.write({ ...row, session_id: 's-erased', seq: 3, kind: 'turn' }), /session_erased/);
await q.pool.end();
