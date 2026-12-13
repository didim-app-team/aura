'use strict';

/**
 * TDD selftest for unwind-bulk-load (no live HydraDB).
 * Run: node external_rags/hydradb/install/unwind-bulk-load/load.selftest.js
 */
const assert = require('assert');
const path = require('path');
const {
  BATCH_CAP,
  chunk,
  groupBy,
  parseArgs,
  parseJsonl,
  buildNodeQuery,
  buildEdgeQuery,
  edgeNeedsPropPath,
  enrichEdges,
  validateIdentifier,
  validateNodeRow,
  validateEdgeRow,
  runBulkLoad,
} = require('./load.js');

async function withMockFetch(impl, fn) {
  const prev = global.fetch;
  global.fetch = impl;
  try {
    await fn();
  } finally {
    global.fetch = prev;
  }
}

function main() {
  assert.strictEqual(BATCH_CAP, 1024);

  assert.deepStrictEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepStrictEqual(chunk([], 10), []);

  assert.throws(() => chunk([1], 0), /chunk/);
  assert.throws(() => chunk([1], 1025), /1024/);

  const grouped = groupBy(
    [
      { id: 1, label: 'Person' },
      { id: 2, label: 'Org' },
      { id: 3, label: 'Person' },
    ],
    (r) => r.label,
  );
  assert.deepStrictEqual([...grouped.keys()], ['Person', 'Org']);
  assert.strictEqual(grouped.get('Person').length, 2);

  assert.strictEqual(validateIdentifier('Person'), 'Person');
  assert.strictEqual(validateIdentifier('WORKS_AT'), 'WORKS_AT');
  assert.throws(() => validateIdentifier('bad-label'), /identifier/);
  assert.throws(() => validateIdentifier(''), /identifier/);

  validateNodeRow({ id: 1, label: 'Person', name: 'A' });
  assert.throws(() => validateNodeRow({ id: 'x', label: 'Person' }), /id/);
  assert.throws(() => validateNodeRow({ id: 1.5, label: 'Person' }), /id/);
  assert.throws(() => validateNodeRow({ id: 1 }), /label/);
  assert.throws(
    () => validateNodeRow({ id: 1, label: 'Person', embedding: [0.1, 0.2] }),
    /list\/vector/,
  );

  validateEdgeRow({ src: 1, dst: 2, type: 'FOLLOWS' });
  validateEdgeRow({ id: 9, src: 1, dst: 2, type: 'FOLLOWS', since: 2020 });
  assert.throws(() => validateEdgeRow({ src: 1, dst: 2 }), /type/);
  assert.throws(() => validateEdgeRow({ src: 'a', dst: 2, type: 'T' }), /src/);
  assert.throws(
    () => validateEdgeRow({ src: 1, dst: 2, type: 'T', vec: { x: 1 } }),
    /list\/vector/,
  );

  assert.strictEqual(edgeNeedsPropPath({ src: 1, dst: 2, type: 'FOLLOWS' }), false);
  assert.strictEqual(edgeNeedsPropPath({ src: 1, dst: 2, type: 'T', since: 1 }), true);

  const enriched = enrichEdges(
    [
      { src: 1, dst: 2, type: 'FOLLOWS' },
      { id: 10, src: 1, dst: 3, type: 'WORKS_AT', since: 2021 },
    ],
    [
      { id: 1, label: 'Person' },
      { id: 2, label: 'Person' },
      { id: 3, label: 'Org' },
    ],
  );
  assert.strictEqual(enriched[1].src_label, 'Person');
  assert.strictEqual(enriched[1].dst_label, 'Org');
  assert.throws(
    () => enrichEdges([{ src: 1, dst: 9, type: 'T', since: 1 }], [{ id: 1, label: 'Person' }]),
    /requires integer id/,
  );

  const nq = buildNodeQuery('Person', ['name', 'city']);
  assert.match(nq, /UNWIND \$rows AS row/);
  assert.match(nq, /MERGE \(n \{id: row\.id\}\)/);
  assert.match(nq, /SET n:Person, n\.name = row\.name, n\.city = row\.city/);

  const nqLabelOnly = buildNodeQuery('Org', []);
  assert.match(nqLabelOnly, /SET n:Org$/);

  const eq = buildEdgeQuery('FOLLOWS');
  assert.match(eq, /CREATE \(a \{id: row\.src\}\)-\[:FOLLOWS\]->\(b \{id: row\.dst\}\)/);

  const eqProps = buildEdgeQuery('WORKS_AT', {
    withProps: true,
    srcLabel: 'Person',
    dstLabel: 'Org',
    props: ['since', 'role'],
  });
  assert.match(eqProps, /MATCH \(a:Person \{id: row\.src\}\), \(b:Org \{id: row\.dst\}\)/);
  assert.match(eqProps, /MERGE \(a\)-\[r:WORKS_AT \{id: row\.id\}\]->\(b\)/);
  assert.match(eqProps, /SET r\.since = row\.since, r\.role = row\.role/);

  const nodesText = [
    '{"id":1,"label":"Person","name":"Alice"}',
    '',
    '{"id":2,"label":"Person","name":"Bob"}',
  ].join('\n');
  const nodes = parseJsonl(nodesText, validateNodeRow);
  assert.strictEqual(nodes.length, 2);

  assert.throws(
    () => parseJsonl('{"id":1}\n', validateNodeRow),
    /label/,
  );

  const args = parseArgs([
    '--nodes',
    'n.jsonl',
    '--edges',
    'e.jsonl',
    '--url',
    'http://127.0.0.1:8443',
    '--token',
    'tok',
    '--chunk',
    '500',
  ]);
  assert.strictEqual(args.nodesPath, 'n.jsonl');
  assert.strictEqual(args.edgesPath, 'e.jsonl');
  assert.strictEqual(args.url, 'http://127.0.0.1:8443');
  assert.strictEqual(args.token, 'tok');
  assert.strictEqual(args.chunk, 500);
  assert.strictEqual(args.namespace, 'aura-lab');

  assert.throws(() => parseArgs(['--nodes', 'n.jsonl']), /--edges|--url|GRAPH_/);

  return withMockFetch(async (url, opts) => {
    const calls = withMockFetch.calls;
    const body = JSON.parse(opts.body);
    calls.push({ url: String(url), headers: opts.headers, body });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true });
      },
    };
  }, async () => {
    withMockFetch.calls = [];
    const fixtureDir = path.join(__dirname, 'fixtures');
    const summary = await runBulkLoad({
      nodesPath: path.join(fixtureDir, 'nodes.jsonl'),
      edgesPath: path.join(fixtureDir, 'edges.jsonl'),
      url: 'http://127.0.0.1:8443',
      token: 'secret',
      namespace: 'aura-lab',
      graphId: 'default',
      cellId: 'cell-0',
      chunk: 1000,
    });

    assert.strictEqual(summary.nodeRows, 3);
    assert.strictEqual(summary.edgeRows, 2);
    assert.strictEqual(summary.nodeBatches, 2); // Person + Org
    assert.strictEqual(summary.edgeBatches, 2); // FOLLOWS topo + WORKS_AT props

    const calls = withMockFetch.calls;
    assert.strictEqual(calls.length, 4);
    assert.match(calls[0].url, /\/v1\/graphs\/default\/query$/);
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer secret');
    assert.strictEqual(calls[0].headers['X-Graph-Namespace'], 'aura-lab');

    // nodes before edges
    assert.match(calls[0].body.query, /MERGE/);
    assert.match(calls[1].body.query, /MERGE/);

    const topoEdge = calls.find((c) =>
      c.body.query.includes('CREATE (a {id: row.src})-[:FOLLOWS]->'),
    );
    assert.ok(topoEdge);

    const propEdge = calls.find((c) => c.body.query.includes('MERGE (a)-[r:WORKS_AT'));
    assert.ok(propEdge);
    assert.match(propEdge.body.query, /SET r\.role = row\.role, r\.since = row\.since|SET r\.since = row\.since, r\.role = row\.role/);
    assert.strictEqual(propEdge.body.parameters.rows[0].id, 10);
    assert.strictEqual(propEdge.body.parameters.rows[0].since, 2021);

    const personBatch = calls.find((c) => c.body.query.includes('SET n:Person'));
    assert.ok(personBatch);
    assert.strictEqual(personBatch.body.parameters.rows.length, 2);
    assert.strictEqual(personBatch.body.cell_id, 'cell-0');

    process.stdout.write('unwind-bulk-load selftest PASS\n');
  });
}

main().catch((err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err) + '\n');
  process.exit(1);
});
