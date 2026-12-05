'use strict';

const assert = require('assert');
const { createAgUiPublisher, isAgUiEvent } = require('./ag-ui-emit');

async function main() {
  const frames = [];
  const pub = createAgUiPublisher(async (_id, e) => frames.push(e), {
    runId: 'run-1',
    sessionId: 'sess-1',
    agent: 'a',
    version: '1',
  });

  await pub.publish('run-1', {
    type: 'run.started',
    run_id: 'run-1',
    session_id: 'sess-1',
    agent: 'a',
    version: '1',
  });
  await pub.publish('run-1', { type: 'token', text: 'Hel' });
  await pub.publish('run-1', { type: 'token', text: 'lo' });
  await pub.publish('run-1', {
    type: 'tool.started',
    tool: 'search',
    tool_call_id: 'call-1',
    args: { q: 'x' },
  });
  await pub.publish('run-1', {
    type: 'tool.finished',
    tool_call_id: 'call-1',
    summary: 'ok',
  });
  await pub.publish('run-1', { type: 'a2ui', messages: [{ createSurface: { surfaceId: 's' } }] });
  await pub.publish('run-1', { type: 'run.completed' });

  assert.strictEqual(frames[0].type, 'RUN_STARTED');
  assert.strictEqual(frames[0].seq, 1);
  assert.strictEqual(frames[1].type, 'TEXT_MESSAGE_START');
  assert.strictEqual(frames[2].type, 'TEXT_MESSAGE_CONTENT');
  assert.strictEqual(frames[2].delta, 'Hel');
  assert.strictEqual(frames[2].messageId, frames[1].messageId);
  assert.strictEqual(frames[3].type, 'TEXT_MESSAGE_CONTENT');
  assert.strictEqual(frames[4].type, 'TEXT_MESSAGE_END');
  assert.strictEqual(frames[5].type, 'TOOL_CALL_START');
  assert.strictEqual(frames[5].toolCallId, 'call-1');
  assert.strictEqual(frames[6].type, 'TOOL_CALL_ARGS');
  assert.ok(String(frames[6].delta).includes('q'));
  assert.strictEqual(frames[7].type, 'TOOL_CALL_END');
  assert.strictEqual(frames[8].type, 'TOOL_CALL_RESULT');
  assert.strictEqual(frames[9].type, 'CUSTOM');
  assert.strictEqual(frames[9].name, 'a2ui');
  assert.strictEqual(frames[frames.length - 1].type, 'RUN_FINISHED');
  assert.strictEqual(frames[frames.length - 1].seq, frames.length);
  assert.ok(isAgUiEvent(frames[0]));
  assert.ok(!isAgUiEvent({ type: 'token' }));

  // Already AG-UI: just stamp seq
  const frames2 = [];
  const pub2 = createAgUiPublisher(async (_id, e) => frames2.push(e), { runId: 'r2' });
  await pub2.publish('r2', {
    type: 'TEXT_MESSAGE_CONTENT',
    messageId: 'm',
    delta: 'x',
  });
  assert.strictEqual(frames2[0].seq, 1);
  assert.strictEqual(frames2[0].type, 'TEXT_MESSAGE_CONTENT');

  console.log('ag-ui-emit.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
