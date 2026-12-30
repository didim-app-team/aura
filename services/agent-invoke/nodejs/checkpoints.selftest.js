'use strict';

const assert = require('assert');
const { createCheckpointStore, createPoolerQuery } = require('./checkpoints');

async function main() {
  const log = [];
  const store = createCheckpointStore({
    query: async (text, params) => {
      log.push({ text, params });
      if (/set_config/.test(text)) {
        assert.ok(text.includes('true'), 'must use is_local=true');
        return { rows: [] };
      }
      if (/INSERT INTO agent_checkpoints/.test(text)) {
        assert.ok(!/memory_/.test(text));
        return { rows: [{ id: 'id-1', seq: params[4] }] };
      }
      if (/FROM agent_checkpoints/.test(text) && /WHERE session_id/.test(text)) {
        assert.ok(/principal_id/.test(text), 'A2A session load must filter principal_id');
        assert.ok(/created_at >= now\(\) - interval '14 days'/.test(text), 'A2A session load must ignore checkpoints older than 14 days');
        assert.strictEqual(params[1], 'p1');
        return {
          rows: [
            {
              state: {
                agent: 'remote',
                a2a: { task_id: 'task-s', context_id: 'ctx-s', state: 'TASK_STATE_INPUT_REQUIRED' },
              },
            },
          ],
        };
      }
      if (/FROM agent_checkpoints/.test(text)) {
        return {
          rows: [
            {
              id: 'id-1',
              run_id: 'run-1',
              seq: 1,
              kind: 'turn',
              state: { step: 1 },
            },
          ],
        };
      }
      return { rows: [] };
    },
  });

  const w = await store.write({
    tenant_id: '11111111-1111-1111-1111-111111111111',
    run_id: 'run-1',
    session_id: 's1',
    principal_id: 'p1',
    seq: 1,
    kind: 'turn',
    state: { step: 1 },
  });
  assert.strictEqual(w.seq, 1);

  await assert.rejects(
    () =>
      store.write({
        tenant_id: '11111111-1111-1111-1111-111111111111',
        run_id: 'run-1',
        principal_id: 'p1',
        seq: 2,
        kind: 'nope',
        state: {},
      }),
    /kind_invalid/,
  );

  await assert.rejects(
    () =>
      store.write({
        tenant_id: '11111111-1111-1111-1111-111111111111',
        run_id: 'run-1',
        principal_id: 'p1',
        seq: 2,
        kind: 'final',
        state: { secrets: { k: 'v' } },
      }),
    /secrets_plaintext_forbidden/,
  );

  const latest = await store.loadLatest(
    '11111111-1111-1111-1111-111111111111',
    'run-1',
  );
  assert.strictEqual(latest.kind, 'turn');
  assert.ok(log.some((e) => /set_config/.test(e.text)));

  const a2a = await store.loadLatestA2aBySession(
    '11111111-1111-1111-1111-111111111111',
    's1',
    'remote',
    'p1',
  );
  assert.deepStrictEqual(a2a, {
    task_id: 'task-s',
    context_id: 'ctx-s',
    state: 'TASK_STATE_INPUT_REQUIRED',
  });
  assert.strictEqual(
    await store.loadLatestA2aBySession(
      '11111111-1111-1111-1111-111111111111',
      's1',
      'remote',
    ),
    null,
  );

  // One connection per transaction: returned after use, closed when its ROLLBACK failed.
  for (const [rollbackFails, reused] of [[false, true], [true, false]]) {
    const log = [];
    let released = 'never';
    const conn = {
      on() {},
      removeListener() {},
      async query(text) {
        log.push(text);
        if (text === 'ROLLBACK' && rollbackFails) throw new Error('connection lost');
        return { rows: [] };
      },
      release: (err) => (released = err),
    };
    const q = createPoolerQuery({ connectionString: 'x' }, class { async connect() { return conn; } });
    await q.withTransaction((query) => query('SELECT 1'));
    assert.deepStrictEqual([log, released], [['BEGIN', 'SELECT 1', 'COMMIT'], undefined]);
    await assert.rejects(q.withTransaction(async () => { throw new Error('boom'); }), /boom/);
    assert.strictEqual(released === undefined, reused);
  }

  console.log('OK: checkpoints.selftest');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
