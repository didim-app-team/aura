'use strict';

const assert = require('assert');
const { createAgUiPublisher } = require('./ag-ui-emit');
const { createTranscriptCollector, FIELD_MAX_CHARS } = require('./transcript-parts');

async function main() {
  // Through the real publisher: legacy frames → AG-UI → parts.
  const col = createTranscriptCollector();
  const pub = createAgUiPublisher(async (_id, e) => col.consume(e), { runId: 'r1' });
  await pub.publish('r1', { type: 'run.started' });
  await pub.publish('r1', { type: 'token', text: '서울 ' });
  await pub.publish('r1', { type: 'token', text: '날씨입니다.' });
  await pub.publish('r1', { type: 'tool.started', tool: 'weather', tool_call_id: 'c1', args: { city: '서울' } });
  await pub.publish('r1', { type: 'tool.finished', tool_call_id: 'c1', result: { temp: 3 } });
  const a2 = [
    { surfaceUpdate: { surfaceId: 's1', components: [{ id: 't', component: { Table: {} } }] } },
    { dataModelUpdate: { surfaceId: 's1', contents: [] } },
  ];
  await pub.publish('r1', { type: 'a2ui', messages: [a2[0]] });
  await pub.publish('r1', { type: 'a2ui', messages: [a2[1]] });
  await pub.publish('r1', { type: 'token', text: '표를 확인하세요.' });
  await pub.publish('r1', { type: 'run.completed' });

  const parts = col.snapshot();
  assert.deepStrictEqual(
    parts.map((p) => p.type),
    ['text', 'tool-call', 'a2ui', 'text'],
  );
  assert.strictEqual(parts[0].text, '서울 날씨입니다.');
  assert.strictEqual(parts[1].toolName, 'weather');
  assert.strictEqual(parts[1].argsText, JSON.stringify({ city: '서울' }));
  assert.deepStrictEqual(parts[1].result, { temp: 3 }, 'small result keeps JSON shape');
  assert.strictEqual(parts[1].status, 'complete');
  assert.deepStrictEqual(parts[2].messages, a2, 'a2ui messages kept in order, one part');
  assert.strictEqual(parts[3].text, '표를 확인하세요.');

  // Tool error + long result capped.
  const c2 = createTranscriptCollector();
  c2.consume({ type: 'TOOL_CALL_START', toolCallId: 'x', toolCallName: 'search' });
  c2.consume({ type: 'TOOL_CALL_RESULT', toolCallId: 'x', content: 'y'.repeat(FIELD_MAX_CHARS + 5), error: 'boom' });
  const [tp] = c2.snapshot();
  assert.strictEqual(tp.status, 'error');
  assert.strictEqual(tp.result.length, FIELD_MAX_CHARS);
  assert.strictEqual(tp.truncated, true);

  // Oversized a2ui → bodies omitted, text kept.
  const c3 = createTranscriptCollector();
  c3.consume({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'hi' });
  c3.consume({ type: 'CUSTOM', name: 'a2ui', value: { messages: [{ big: 'z'.repeat(300 * 1024) }] } });
  const p3 = c3.snapshot();
  assert.deepStrictEqual(p3, [
    { type: 'text', text: 'hi' },
    { type: 'a2ui', messages: [], omitted: true },
  ]);

  // Ignored events and empty text.
  const c4 = createTranscriptCollector();
  c4.consume({ type: 'STATE_SNAPSHOT', snapshot: {} });
  c4.consume({ type: 'CUSTOM', name: 'hitl.request', value: {} });
  c4.consume({ type: 'TEXT_MESSAGE_START', messageId: 'e' });
  assert.deepStrictEqual(c4.snapshot(), []);

  console.log('transcript-parts.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
