'use strict';

/**
 * TDD selftest for PuppyGraph lab MCP bridge (no live PuppyGraph).
 * Run: node external_rags/puppygraph/install/mcp-bridge/server.selftest.js
 */
const assert = require('assert');
const {
  handleJsonRpc,
  isWriteCypher,
  TOOLS,
} = require('./server.js');

async function withMockFetch(impl, fn) {
  const prev = global.fetch;
  global.fetch = impl;
  try {
    await fn();
  } finally {
    global.fetch = prev;
  }
}

async function main() {
  assert.strictEqual(TOOLS.length, 1);
  assert.strictEqual(TOOLS[0].name, 'puppygraph_query');

  assert.strictEqual(isWriteCypher('MATCH (n) RETURN n LIMIT 1'), false);
  assert.strictEqual(isWriteCypher('CREATE (n:X) RETURN n'), true);
  assert.strictEqual(isWriteCypher('MATCH (n) SET n.x = 1'), true);

  const listed = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  assert.strictEqual(listed.result.tools[0].name, 'puppygraph_query');

  const rejected = await handleJsonRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'puppygraph_query',
      arguments: { query: 'CREATE (n:Person {name: "x"}) RETURN n' },
    },
  });
  assert.ok(rejected.error, 'write cypher must error');
  assert.match(rejected.error.message, /read_only/);

  await withMockFetch(async (url, opts) => {
    assert.match(String(url), /\/submitCypher$/);
    assert.strictEqual(opts.method, 'POST');
    assert.ok(String(opts.headers.Authorization || '').startsWith('Basic '));
    const body = JSON.parse(opts.body);
    assert.strictEqual(body.query, 'MATCH (n) RETURN n LIMIT 1');
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ rows: [{ n: 1 }] });
      },
    };
  }, async () => {
    const ok = await handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'puppygraph_query',
        arguments: { query: 'MATCH (n) RETURN n LIMIT 1' },
      },
    });
    assert.ok(!ok.error, JSON.stringify(ok));
    assert.deepStrictEqual(ok.result.structuredContent, { rows: [{ n: 1 }] });
  });

  process.stdout.write('puppygraph mcp-bridge selftest PASS\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
