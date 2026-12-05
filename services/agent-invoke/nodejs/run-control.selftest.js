'use strict';

const assert = require('assert');
const { buildControlSubject, RunControl, pumpControl } = require('./run-control');
const { invokeOnce } = require('./handler');

assert.strictEqual(buildControlSubject('abc'), 'aura.control.abc');
assert.throws(() => buildControlSubject('a.b'), /run_id_invalid/);

async function main() {
  const ctl = new RunControl();
  assert.strictEqual(ctl.apply({ type: 'cancel' }), 'cancel');
  assert.strictEqual(ctl.cancelled, true);
  assert.throws(() => ctl.raiseIfCancelled(), (e) => e.code === 'cancelled');

  const ctl2 = new RunControl();
  const p = ctl2.waitHitl('i1', 1000);
  setImmediate(() => {
    assert.strictEqual(
      ctl2.apply({ type: 'hitl.resume', interrupt_id: 'i1', payload: { ok: true } }),
      'hitl.resume',
    );
  });
  const got = await p;
  assert.strictEqual(got.payload.ok, true);
  assert.strictEqual(ctl2.apply({ type: 'tool_result', toolCallId: 'c1', result: 9 }), 'tool_result');
  assert.strictEqual(ctl2.toolResults.get('c1'), 9);
  assert.strictEqual(ctl2.apply({ type: 'a2ui.action', surfaceId: 's' }), 'a2ui.action');

  const waitA2 = ctl2.waitA2uiAction('s2', 500);
  setImmediate(() => {
    ctl2.apply({ type: 'a2ui.action', surfaceId: 's2', payload: { v: 1 } });
  });
  const a2 = await waitA2;
  assert.strictEqual(a2.payload.v, 1);

  const waitTool = ctl2.waitToolResult('c2', 500);
  setImmediate(() => {
    ctl2.apply({ type: 'tool_result', toolCallId: 'c2', result: 'ok' });
  });
  assert.strictEqual((await waitTool).result, 'ok');

  const pumpCtl = new RunControl();
  await pumpControl({
    runId: 'r1',
    subscribe: async function* () {
      yield { type: 'tool_result', toolCallId: 'x', result: 1 };
      yield { type: 'cancel' };
    },
    control: pumpCtl,
  });
  assert.strictEqual(pumpCtl.cancelled, true);

  // invokeOnce wires runControl + cancel mid-turn
  const frames = [];
  const runControl = new RunControl();
  try {
    await invokeOnce(
      {
        run_id: '019a0000-0000-7000-8000-000000000001',
        agent: 'demo',
        version: '1.0.0',
        principal: { id: 'u', tenant_id: 't' },
        stream: true,
        input: { text: 'hi' },
      },
      {
        resolve: async () => ({ runtime: 'nodejs', cfg: {}, source: {} }),
        recall: async () => ({ items: [] }),
        publishStream: async (_id, f) => frames.push(f),
        runControl,
        runTurn: async (ctx) => {
          ctx.runControl.apply({ type: 'cancel' });
          ctx.runControl.raiseIfCancelled();
          return { text: 'nope' };
        },
      },
    );
    assert.fail('expected cancel');
  } catch (e) {
    assert.strictEqual(e.code, 'cancelled');
  }
  assert.ok(
    frames.some(
      (f) =>
        (f.type === 'error' && f.code === 'cancelled') ||
        (f.type === 'RUN_ERROR' && (f.code === 'cancelled' || f.message === 'cancelled')),
    ),
  );

  console.log('run-control.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
