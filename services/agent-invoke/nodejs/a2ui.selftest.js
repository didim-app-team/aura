'use strict';

const assert = require('assert');
const { validateA2uiMessages, emitA2ui, emitA2uiAndWait } = require('./a2ui');
const { RunControl } = require('./run-control');

const ok = validateA2uiMessages([
  {
    createSurface: {
      surfaceId: 's1',
      components: [{ id: '1', component: 'Text', text: 'hi' }],
    },
  },
]);
assert.strictEqual(ok.ok, true);

const bad = validateA2uiMessages([
  {
    createSurface: {
      components: [{ id: '1', component: 'Evil' }],
    },
  },
]);
assert.strictEqual(bad.ok, false);
assert.ok(bad.rejected.includes('Evil'));

async function main() {
  const frames = [];
  const ctx = {
    run_id: 'r1',
    publishStream: async (_id, f) => frames.push(f),
    runControl: new RunControl(),
  };
  await emitA2ui(ctx, [
    { createSurface: { surfaceId: 's', components: [{ id: 'a', component: 'Button' }] } },
  ]);
  assert.strictEqual(frames[0].type, 'a2ui');

  try {
    await emitA2ui(ctx, [
      { createSurface: { components: [{ id: 'x', component: 'Nope' }] } },
    ]);
    assert.fail('expected reject');
  } catch (e) {
    assert.strictEqual(e.code, 'a2ui_catalog_rejected');
  }

  const p = emitA2uiAndWait(
    ctx,
    [{ createSurface: { surfaceId: 'w', components: [{ id: 'b', component: 'Card' }] } }],
    { wait: true, surfaceId: 'w', timeoutMs: 500 },
  );
  setImmediate(() => {
    ctx.runControl.apply({ type: 'a2ui.action', surfaceId: 'w', payload: { ok: 1 } });
  });
  const waited = await p;
  assert.strictEqual(waited.waited, true);
  assert.strictEqual(waited.action.payload.ok, 1);

  console.log('a2ui.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
