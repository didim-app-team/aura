'use strict';

// Answer sources (deploy/docs/chat-answer-sources.md). Python parity: python/test_answer_sources.py.
const assert = require('assert');
const http = require('http');
const { SOURCES_PROMPT, createSourceCollector, safeUrl, claimsSources, stripHistoryMarkers } = require('./answer-sources');
const { createTranscriptCollector, PARTS_MAX_BYTES } = require('./transcript-parts');
const { createAgentRunTurn } = require('./run-turn-create-agent');
const { invokeOnce } = require('./handler');
const fixture = require('../testdata/answer_sources.json');

const SEARCH = [{ server: 'tavily', version: '1', name: 'tavily-search' }];
const reply = (tool) => ({
  type: 'mcp.tool.done', ok: true, tool,
  result: { ok: true, tool, results: [{ title: '보고서', url: 'https://example.com/r', content: 'x'.repeat(5000) }] },
});
const FOUND = {
  web: 'found', internal: 'not_searched',
  sources: [{ n: 1, kind: 'web', title: '보고서', publisher: null, published_at: null, url: 'https://example.com/r' }],
};
const NONE = { web: 'not_searched', internal: 'not_searched', sources: [] };

const completion = (message) => ({ object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', ...message } }] });
const callTool = completion({ content: '', tool_calls: [{ id: 'c0', type: 'function', function: { name: 'tavily-search', arguments: '{}' } }] });

/** Real createAgent behind the handler; a local HTTP server plays the LLM Gateway. */
async function run(replies, { tools = SEARCH, mcpTool, deps, task } = {}) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      calls.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(replies[Math.min(calls.length, replies.length) - 1]));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const events = [];
  const captured = [];
  try {
    await invokeOnce(
      { run_id: 'r1', agent: 'a', version: '1', session_id: 's1', stream: true, input: { text: 'hi' }, principal: { id: 'u', tenant_id: 't' }, ...task },
      {
        llmGatewayBaseUrl: `http://127.0.0.1:${srv.address().port}`,
        resolve: async (r) => (r.kind === 'agent'
          ? { runtime: 'nodejs', cfg: { a2ui: false, tools }, source: { entrypoint: 'aura:createAgent' } }
          : { runtime: 'nodejs' }),
        recall: async () => ({ items: [] }),
        mcpTool: mcpTool || (async (q) => reply(q.tool)),
        publishStream: async (_id, e) => events.push(e),
        publishCapture: async (e) => captured.push(e),
        ...deps,
      },
    );
  } finally {
    srv.closeAllConnections();
    srv.close();
  }
  return {
    calls, events,
    sources: events.filter((e) => e.type === 'CUSTOM' && e.name === 'answer.sources').map((e) => e.value),
    parts: captured[0].payload.recent_turns[1].parts,
  };
}

async function main() {
  assert.strictEqual(SOURCES_PROMPT, fixture.prompt);
  for (const c of fixture.cases) {
    const col = createSourceCollector(c.tools, c.unavailable || []);
    const notes = c.calls.map((k) => col.record(k.tool, k.out));
    if (c.notes) assert.deepStrictEqual(notes, c.notes, c.name);
    assert.deepStrictEqual(col.finish(c.text === undefined ? '답변입니다.' : c.text), c.expect, c.name);
  }
  for (const u of fixture.good_urls) assert.strictEqual(safeUrl(u), u);
  for (const u of fixture.bad_urls) assert.strictEqual(safeUrl(u), null, String(u));
  for (const [t, want] of fixture.claims) assert.strictEqual(claimsSources(t), want, t);
  for (const [t, want] of fixture.history) assert.strictEqual(stripHistoryMarkers(t), want, t);

  // History keeps the part even when the turn is too big.
  const tr = createTranscriptCollector();
  tr.consume({ type: 'TEXT_MESSAGE_CONTENT', messageId: 'm', delta: 'x'.repeat(PARTS_MAX_BYTES) });
  tr.consume({ type: 'CUSTOM', name: 'a2ui', value: [{ a: 1 }] });
  tr.consume({ type: 'CUSTOM', name: 'answer.sources', value: FOUND });
  const big = tr.snapshot();
  assert.strictEqual(big[1].omitted, true);
  assert.deepStrictEqual(big[2], { type: 'answer-sources', ...FOUND });

  // A whole turn: the result is longer than the 4000 characters of TOOL_CALL_RESULT.
  const r = await run([callTool, completion({ content: '커졌다 [1].' })], {
    task: { messages: [{ role: 'user', content: 'q [3]' }, { role: 'assistant', content: '예전 [2].' }] },
  });
  assert.deepStrictEqual(r.sources, [FOUND]);
  assert.deepStrictEqual(r.parts[r.parts.length - 1], { type: 'answer-sources', ...FOUND });
  assert.ok(r.events.find((e) => e.type === 'TOOL_CALL_RESULT').content.endsWith('…'));
  assert.ok(r.calls[0].messages[0].content.includes(SOURCES_PROMPT));
  assert.deepStrictEqual(r.calls[0].messages.slice(1, 3).map((m) => m.content), ['q [3]', '예전.']);
  assert.ok(r.calls[1].messages.find((m) => m.role === 'tool').content.endsWith('[Sources]\n[1] 보고서 — https://example.com/r'));

  const denied = await run([callTool, completion({ content: '실패.' })], {
    mcpTool: async () => ({ type: 'mcp.tool.error', ok: false, error: 'acl_denied' }),
  });
  assert.deepStrictEqual(denied.sources, [{ ...NONE, web: 'failed' }]);

  const plain = await run([completion({ content: '안녕.' })], { tools: [] });
  assert.deepStrictEqual(plain.sources, []);
  assert.ok(!plain.calls[0].messages[0].content.includes('[Sources]'));
  const claimed = await run([completion({ content: '본문\n\n## 참고문헌\n- 책' })], { tools: [] });
  assert.deepStrictEqual(claimed.sources, [NONE]);

  // Only the runtime may send sources.
  const forged = await run([completion({ content: '' })], {
    deps: {
      runTurn: async (ctx) => {
        await ctx.publishStream(ctx.run_id, { type: 'token', text: '가짜' });
        await ctx.publishStream(ctx.run_id, { type: 'CUSTOM', name: 'answer.sources', value: FOUND });
        return { text: '가짜' };
      },
    },
  });
  assert.deepStrictEqual(forged.sources, []);
  assert.deepStrictEqual(forged.parts, [{ type: 'text', text: '가짜' }]);

  // A sub-agent collects nothing; a broken result does not fail the turn.
  const turn = async (extra, out) => {
    const events = [];
    const res = await createAgentRunTurn({
      run_id: 'r', agent: 'a', version: '1', stream: true, input: { text: 'hi' }, cfg: { tools: SEARCH, a2ui: false },
      mcpTool: async () => out, publishStream: async (_i, e) => events.push(e),
      createAgent: ({ tools }) => ({ async invoke() { await tools[0].invoke({}); return { content: '답 [1].' }; } }),
      ...extra,
    });
    return { res, events };
  };
  const child = await turn({ depth: 2 }, reply('tavily-search'));
  assert.ok(!child.events.some((e) => e.name === 'answer.sources'));
  const broken = { ok: true, tool: 'tavily-search', results: [{ url: 'https://example.com/', toJSON: () => ({}), get title() { throw new Error('secret-title'); } }] };
  const warned = [];
  const warn = console.warn;
  console.warn = (m) => warned.push(String(m));
  const b = await turn({}, broken);
  console.warn = warn;
  assert.strictEqual(b.res.text, '답 [1].');
  assert.ok(!b.events.some((e) => e.name === 'answer.sources'));
  assert.deepStrictEqual(warned, ['agent-invoke: answer sources skipped']);
  console.log('answer-sources.selftest: PASS');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
