'use strict';

/**
 * TDD: validate register.example.json shape for sql-mcp pack.
 * Run: node external_rags/sql-mcp/register/register.selftest.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const p = path.join(__dirname, 'register.example.json');
const doc = JSON.parse(fs.readFileSync(p, 'utf8'));

assert.strictEqual(doc.mcp_source.kind, 'mcp');
assert.strictEqual(doc.mcp_source.name, 'sql-mcp-rag');
assert.strictEqual(doc.mcp_source.runtime, 'nodejs');
assert.strictEqual(doc.mcp_source.entrypoint, 'aura:streamableHttp');
assert.ok(!('function' in doc.mcp_source) || doc.mcp_source.function == null);
assert.strictEqual(doc.mcp_source.config.transport, 'streamable_http');
assert.match(doc.mcp_source.config.mcp_endpoint, /\/mcp$/);
assert.ok(!/stdio/i.test(doc.mcp_source.config.mcp_endpoint));

const names = doc.agent_tools_fragment.map((t) => t.name).sort();
assert.deepStrictEqual(names, [
  'describe_table',
  'execute_sql',
  'list_databases',
  'list_tables',
  'sample_column',
  'search_columns',
]);
for (const t of doc.agent_tools_fragment) {
  assert.strictEqual(t.server, 'sql-mcp-rag');
  assert.strictEqual(t.version, '1');
}

assert.deepStrictEqual(doc.egress_hosts, ['sql-mcp.sql-mcp.svc.cluster.local']);
assert.ok(Array.isArray(doc.non_goals) && doc.non_goals.length >= 3);
assert.ok(doc.non_goals.some((g) => /runtime=custom|Function alias/i.test(g)));

process.stdout.write('sql-mcp register.selftest PASS\n');
