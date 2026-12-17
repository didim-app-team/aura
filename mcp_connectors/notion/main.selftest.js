'use strict';

const assert = require('assert');
const { factory } = require('./main');

const TOKEN = 'ntn_lab_token_123';
const SECRETS = { notion_api_key: TOKEN };

// agent-builder notion 서버가 노출하던 이름 그대로 (`API-<operationId>`, notion-openapi.json 19개).
const ORIGINAL_NAMES = [
  'API-get-user',
  'API-get-users',
  'API-get-self',
  'API-post-database-query',
  'API-post-search',
  'API-get-block-children',
  'API-patch-block-children',
  'API-retrieve-a-block',
  'API-update-a-block',
  'API-delete-a-block',
  'API-retrieve-a-page',
  'API-patch-page',
  'API-post-page',
  'API-create-a-database',
  'API-update-a-database',
  'API-retrieve-a-database',
  'API-retrieve-a-page-property',
  'API-retrieve-a-comment',
  'API-create-a-comment',
];

/** Fake Notion API. Records every call; replies with `reply(call)` or a default echo. */
function fakeNotion(reply) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = {
      method: init.method || 'GET',
      url: u,
      headers: init.headers || {},
      body: init.body != null ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const r = reply ? reply(call) : null;
    const status = (r && r.status) || 200;
    const json = (r && r.json) || { object: 'page', id: 'p1', request_id: 'req-1' };
    return { ok: status < 400, status, async json() { return json; } };
  };
  return { fetchImpl, calls };
}

function last(calls) {
  return calls[calls.length - 1];
}

async function testListTools() {
  const mcp = factory({}, SECRETS);
  const listed = await mcp.listTools();
  assert.strictEqual(listed.ok, true);
  assert.strictEqual(listed.tools.length, 19);
  assert.deepStrictEqual(listed.tools.map((t) => t.name).sort(), [...ORIGINAL_NAMES].sort());
  for (const t of listed.tools) {
    assert.ok(t.name.length <= 64);
    assert.match(t.description, /^Notion \| /);
    assert.strictEqual(t.inputSchema.type, 'object');
    assert.ok(t.inputSchema.properties && typeof t.inputSchema.properties === 'object');
    // Only the MCP shape is exposed — no executor internals, no dangling refs.
    assert.deepStrictEqual(Object.keys(t).sort(), ['description', 'inputSchema', 'name']);
    assert.ok(!JSON.stringify(t).includes('$ref'));
  }
  const byName = Object.fromEntries(listed.tools.map((t) => [t.name, t]));
  assert.deepStrictEqual(byName['API-retrieve-a-page'].inputSchema.required, ['page_id']);
  assert.deepStrictEqual(byName['API-patch-block-children'].inputSchema.required, ['block_id', 'children']);
  assert.deepStrictEqual(Object.keys(byName['API-post-search'].inputSchema.properties).sort(), [
    'filter',
    'page_size',
    'query',
    'sort',
    'start_cursor',
  ]);
  // Search filter/sort constraints are schema, not just prose (models guessed {"object":"page"}).
  const search = byName['API-post-search'].inputSchema.properties;
  assert.deepStrictEqual(search.filter.required, ['property', 'value']);
  assert.strictEqual(search.filter.additionalProperties, false);
  assert.deepStrictEqual(search.filter.properties.property.enum, ['object']);
  assert.deepStrictEqual(search.filter.properties.value.enum, ['page', 'database']);
  assert.strictEqual(search.filter.properties.value.type, 'string');
  assert.match(search.filter.description, /"property": "object", "value": "page"/);
  assert.deepStrictEqual(search.sort.required, ['direction', 'timestamp']);
  assert.deepStrictEqual(search.sort.properties.direction.enum, ['ascending', 'descending']);
  assert.deepStrictEqual(search.sort.properties.timestamp.enum, ['last_edited_time']);
  // Overrides never touch the generated table and reject unknown targets.
  const { TOOL_TABLE: generated } = require('./lib/tools');
  const { applySchemaOverrides } = require('./lib/schema-overrides');
  assert.strictEqual(generated.find((t) => t.name === 'API-post-search').inputSchema.properties.filter.required, undefined);
  assert.throws(() => applySchemaOverrides(generated, { 'API-nope': { x: {} } }), /unknown tool/);
  assert.throws(() => applySchemaOverrides(generated, { 'API-post-search': { nope: {} } }), /has no nope/);

  // listTools needs no credentials.
  assert.strictEqual((await factory({}, null).listTools()).tools.length, 19);
}

async function testRequests() {
  const n = fakeNotion((call) => {
    if (call.url.pathname === '/v1/search') {
      return {
        json: {
          object: 'list',
          results: [{ object: 'page', id: 'p1' }],
          next_cursor: null,
          has_more: false,
          type: 'page_or_database',
          page_or_database: {},
          request_id: 'req-9',
        },
      };
    }
    return null;
  });
  const mcp = factory({ fetchImpl: n.fetchImpl }, SECRETS);

  // search — POST JSON body, default Notion-Version, compact list response.
  const s = await mcp.runTool({
    tool: 'API-post-search',
    arguments: { query: '회의록', filter: { property: 'object', value: 'page' }, page_size: 5 },
  });
  assert.strictEqual(s.ok, true, JSON.stringify(s));
  assert.strictEqual(s.tool, 'API-post-search');
  assert.deepStrictEqual(s.results, [{ object: 'page', id: 'p1' }]);
  assert.strictEqual(s.has_more, false);
  assert.strictEqual(s.next_cursor, null);
  assert.ok(!('request_id' in s), 'request_id is dropped');
  assert.ok(!('page_or_database' in s), 'empty type placeholder is dropped');
  let c = last(n.calls);
  assert.strictEqual(c.method, 'POST');
  assert.strictEqual(c.url.origin, 'https://api.notion.com');
  assert.strictEqual(c.url.pathname, '/v1/search');
  assert.strictEqual(c.url.search, '');
  assert.strictEqual(c.headers.authorization, `Bearer ${TOKEN}`);
  assert.strictEqual(c.headers['notion-version'], '2022-06-28');
  assert.strictEqual(c.headers['content-type'], 'application/json');
  assert.deepStrictEqual(c.body, { query: '회의록', filter: { property: 'object', value: 'page' }, page_size: 5 });

  // retrieve page — GET, path param encoded, query param, no body; ctx.input alias.
  const p = await mcp.runTool({
    tool: 'API-retrieve-a-page',
    input: { page_id: 'abc/def', filter_properties: 'title' },
  });
  assert.strictEqual(p.ok, true, JSON.stringify(p));
  assert.strictEqual(p.id, 'p1');
  assert.ok(!('request_id' in p));
  c = last(n.calls);
  assert.strictEqual(c.method, 'GET');
  assert.strictEqual(c.url.pathname, '/v1/pages/abc%2Fdef');
  assert.strictEqual(c.url.searchParams.get('filter_properties'), 'title');
  assert.strictEqual(c.body, undefined);
  assert.ok(!('content-type' in c.headers));

  // Notion URL as id → bare page id.
  await mcp.runTool({
    tool: 'API-retrieve-a-page',
    arguments: { page_id: 'https://www.notion.so/team/Weekly-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d?pvs=4' },
  });
  assert.strictEqual(last(n.calls).url.pathname, '/v1/pages/1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d');

  // patch block children — PATCH, path param stripped from body, stringified JSON array parsed.
  const children = [{ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: '안녕' } }] } }];
  const pb = await mcp.runTool({
    tool: 'API-patch-block-children',
    arguments: { block_id: 'b1', children: JSON.stringify(children) },
  });
  assert.strictEqual(pb.ok, true, JSON.stringify(pb));
  c = last(n.calls);
  assert.strictEqual(c.method, 'PATCH');
  assert.strictEqual(c.url.pathname, '/v1/blocks/b1/children');
  assert.deepStrictEqual(c.body, { children });

  // database query — path + array query param (repeated) + body; numeric string coerced.
  await mcp.runTool({
    tool: 'API-post-database-query',
    arguments: {
      database_id: 'db1',
      filter_properties: ['a1', 'b2'],
      filter: { property: 'Status', status: { equals: 'Done' } },
      sorts: [{ property: 'Due', direction: 'ascending' }],
      page_size: '10',
    },
  });
  c = last(n.calls);
  assert.strictEqual(c.method, 'POST');
  assert.strictEqual(c.url.pathname, '/v1/databases/db1/query');
  assert.deepStrictEqual(c.url.searchParams.getAll('filter_properties'), ['a1', 'b2']);
  assert.deepStrictEqual(c.body, {
    filter: { property: 'Status', status: { equals: 'Done' } },
    sorts: [{ property: 'Due', direction: 'ascending' }],
    page_size: 10,
  });

  // GET list with query only; unknown args are not forwarded.
  await mcp.runTool({ tool: 'API-get-users', arguments: { page_size: 3, bogus: 'x' } });
  c = last(n.calls);
  assert.strictEqual(c.url.pathname, '/v1/users');
  assert.strictEqual(c.url.search, '?page_size=3');

  // property item — two path params.
  await mcp.runTool({ tool: 'API-retrieve-a-page-property', arguments: { page_id: 'p1', property_id: 'a%3Bb' } });
  assert.strictEqual(last(n.calls).url.pathname, '/v1/pages/p1/properties/a%253Bb');

  // update block — `type` wrapper is unfolded into the real block-type key.
  await mcp.runTool({
    tool: 'API-update-a-block',
    arguments: { block_id: 'b1', type: { to_do: { checked: true } } },
  });
  c = last(n.calls);
  assert.strictEqual(c.method, 'PATCH');
  assert.deepStrictEqual(c.body, { to_do: { checked: true } });

  // POST without any body args still sends a JSON object.
  await mcp.runTool({ tool: 'API-post-search', arguments: {} });
  assert.deepStrictEqual(last(n.calls).body, {});

  // DELETE — no body.
  await mcp.runTool({ tool: 'API-delete-a-block', arguments: { block_id: 'b9' } });
  c = last(n.calls);
  assert.strictEqual(c.method, 'DELETE');
  assert.strictEqual(c.body, undefined);

  // admin notion_version override.
  const v = fakeNotion();
  await factory({ fetchImpl: v.fetchImpl, notion_version: '2025-09-03' }, SECRETS).runTool({
    tool: 'API-get-self',
    arguments: {},
  });
  assert.strictEqual(last(v.calls).headers['notion-version'], '2025-09-03');
  assert.strictEqual(last(v.calls).url.pathname, '/v1/users/me');
}

async function testErrors() {
  const n = fakeNotion();
  const mcp = factory({ fetchImpl: n.fetchImpl }, SECRETS);

  const missing = await mcp.runTool({ tool: 'API-retrieve-a-page', arguments: {} });
  assert.deepStrictEqual(missing, { ok: false, error: 'page_id_required', tool: 'API-retrieve-a-page' });
  const missing2 = await mcp.runTool({ tool: 'API-retrieve-a-page-property', arguments: { page_id: 'p1', property_id: '  ' } });
  assert.strictEqual(missing2.error, 'property_id_required');
  assert.strictEqual(n.calls.length, 0, 'no request for missing path params');

  const unknown = await mcp.runTool({ tool: 'API-nope', arguments: {} });
  assert.strictEqual(unknown.error, 'unknown_tool');
  assert.strictEqual(unknown.tool, 'API-nope');

  const noSecrets = await factory({ fetchImpl: n.fetchImpl }, null).runTool({ tool: 'API-get-self', arguments: {} });
  assert.deepStrictEqual(noSecrets, { ok: false, error: 'secrets_unresolved', missing: ['notion_api_key'] });
  const blank = await factory({ fetchImpl: n.fetchImpl }, { notion_api_key: '  ' }).runTool({ tool: 'API-get-self' });
  assert.strictEqual(blank.error, 'secrets_unresolved');
  assert.strictEqual(n.calls.length, 0);

  const denied = fakeNotion(() => ({
    status: 404,
    json: {
      object: 'error',
      status: 404,
      code: 'object_not_found',
      message: 'Could not find page with ID: p1. Make sure the relevant pages and databases are shared with your integration.',
      request_id: 'req-x',
    },
  }));
  const err = await factory({ fetchImpl: denied.fetchImpl }, SECRETS).runTool({
    tool: 'API-retrieve-a-page',
    arguments: { page_id: 'p1' },
  });
  assert.deepStrictEqual(err, {
    ok: false,
    error: 'upstream_error',
    tool: 'API-retrieve-a-page',
    status: 404,
    code: 'object_not_found',
    message: 'Could not find page with ID: p1. Make sure the relevant pages and databases are shared with your integration.',
  });

  const badHtml = await factory(
    {
      fetchImpl: async () => ({ ok: false, status: 502, async json() { throw new Error('not json'); } }),
    },
    SECRETS,
  ).runTool({ tool: 'API-get-self', arguments: {} });
  assert.strictEqual(badHtml.error, 'upstream_error');
  assert.strictEqual(badHtml.status, 502);

  const net = await factory(
    {
      fetchImpl: async () => {
        throw new Error(`connect failed Bearer ${TOKEN}`);
      },
    },
    SECRETS,
  ).runTool({ tool: 'API-get-self', arguments: {} });
  assert.strictEqual(net.error, 'upstream_error');
  assert.strictEqual(net.status, 0);
  assert.strictEqual(net.reason, 'network_error');

  for (const r of [err, badHtml, net, noSecrets]) {
    assert.ok(!JSON.stringify(r).includes(TOKEN), 'token must not leak into results');
  }
}

async function main() {
  await testListTools();
  await testRequests();
  await testErrors();
  console.log('mcp_connectors/notion selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
