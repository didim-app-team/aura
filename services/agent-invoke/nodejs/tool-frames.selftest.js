'use strict';

// MCP tool stream frames: paired id, args and the real result (AG-UI TOOL_CALL_*).
const assert = require('assert');
const { mcpReply, toolCallFrames, toolResultContent, TOOL_RESULT_MAX_CHARS } = require('./tool-frames');
const { createAgUiPublisher } = require('./ag-ui-emit');

async function collect(frames) {
  const events = [];
  const pub = createAgUiPublisher(async (_id, e) => events.push(e), { runId: 'run-1' });
  for (const f of frames) await pub.publish('run-1', f);
  return events;
}

async function main() {
  // Builder: shared id, args on start, result (+ error) on finish.
  const { started, finished } = toolCallFrames('weather', 'weather', { latitude: 37.5 });
  assert.strictEqual(started.type, 'tool.started');
  assert.ok(started.tool_call_id);
  assert.deepStrictEqual(started.args, { latitude: 37.5 });
  const ok = finished({ ok: true, result: { temperature: 7.7 } });
  assert.strictEqual(ok.tool_call_id, started.tool_call_id);
  assert.ok(ok.result.includes('7.7'));
  assert.strictEqual(ok.error, undefined);
  const bad = finished({ ok: false, error: 'upstream_timeout' });
  assert.strictEqual(bad.error, 'upstream_timeout');
  assert.notStrictEqual(toolCallFrames('a', 's', {}).started.tool_call_id, started.tool_call_id);

  // Cap.
  const long = toolResultContent({ blob: 'x'.repeat(TOOL_RESULT_MAX_CHARS * 2) });
  assert.ok(long.length <= TOOL_RESULT_MAX_CHARS + 1 && long.endsWith('…'));
  assert.strictEqual(toolResultContent('plain'), 'plain');

  // Emitter: args → TOOL_CALL_ARGS, result content and error forwarded, ids paired.
  let ev = await collect([started, bad]);
  const start = ev.find((e) => e.type === 'TOOL_CALL_START');
  const args = ev.find((e) => e.type === 'TOOL_CALL_ARGS');
  const end = ev.find((e) => e.type === 'TOOL_CALL_END');
  const res = ev.find((e) => e.type === 'TOOL_CALL_RESULT');
  assert.deepStrictEqual(JSON.parse(args.delta), { latitude: 37.5 });
  assert.strictEqual(end.toolCallId, start.toolCallId);
  assert.strictEqual(res.toolCallId, start.toolCallId);
  assert.ok(res.content.includes('upstream_timeout'));
  assert.strictEqual(res.error, 'upstream_timeout');

  // Two calls in a row without ids still pair (open stack cleared after RESULT).
  ev = await collect([
    { type: 'tool.started', tool: 'a' },
    { type: 'tool.finished', tool: 'a', result: 'r1' },
    { type: 'tool.started', tool: 'b' },
    { type: 'tool.finished', tool: 'b', result: 'r2' },
  ]);
  const starts = ev.filter((e) => e.type === 'TOOL_CALL_START');
  const results = ev.filter((e) => e.type === 'TOOL_CALL_RESULT');
  assert.strictEqual(results[0].toolCallId, starts[0].toolCallId);
  assert.strictEqual(results[1].toolCallId, starts[1].toolCallId);
  assert.strictEqual(results[1].content, 'r2');

  // mcp-invoke envelope (live aura.rpc.mcp.tool reply) → payload / {ok:false,error,inputs}.
  const tools = [{ name: 'API-post-search', inputSchema: { type: 'object' } }];
  assert.deepStrictEqual(
    mcpReply({ id: 'm', type: 'mcp.invoke.done', tenant_id: 't', payload: { action: 'list', tools } }),
    { action: 'list', tools },
  );
  assert.deepStrictEqual(
    mcpReply({ type: 'mcp.invoke.done', payload: { action: 'call', result: { ok: true, n: 1 } } }),
    { action: 'call', result: { ok: true, n: 1 } },
  );
  assert.deepStrictEqual(
    mcpReply({ type: 'mcp.invoke.error', error: 'inputs_required', inputs: ['notion_api_key'] }),
    { ok: false, error: 'inputs_required', inputs: ['notion_api_key'] },
  );
  assert.deepStrictEqual(mcpReply({ type: 'mcp.invoke.error', ok: false, error: 'bundle_checksum_mismatch' }), {
    ok: false,
    error: 'bundle_checksum_mismatch',
  });
  assert.deepStrictEqual(mcpReply({ ok: true, tools }), { ok: true, tools });
  assert.strictEqual(mcpReply('text'), 'text');

  // An answer to an approval request is not told as an error (shared cases with Python).
  const declined = require('../testdata/not_approved.json');
  const { toolOutputForModel } = require('./tool-frames');
  for (const c of declined.cases) {
    const [told, data] = toolOutputForModel(declined.tool, c.out).split('\n');
    assert.strictEqual(told, c.told);
    assert.deepStrictEqual(JSON.parse(data), c.out);
  }

  console.log('tool-frames.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
