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

/** Minimal JSON Schema check (type · enum · required · properties · additionalProperties · items · oneOf). */
function schemaErrors(schema, value, path = '$') {
  const errs = [];
  const types = schema.type == null ? [] : [].concat(schema.type);
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
  if (types.length && !types.includes(typeOf(value))) return [`${path}: want ${types} got ${typeOf(value)}`];
  if (schema.enum && !schema.enum.includes(value)) errs.push(`${path}: not in enum`);
  if (schema.oneOf && schema.oneOf.filter((s) => schemaErrors(s, value, path).length === 0).length !== 1) {
    errs.push(`${path}: oneOf`);
  }
  if (typeOf(value) === 'object') {
    for (const k of schema.required || []) if (!(k in value)) errs.push(`${path}.${k}: required`);
    for (const [k, v] of Object.entries(value)) {
      const sub = schema.properties && schema.properties[k];
      if (sub) errs.push(...schemaErrors(sub, v, `${path}.${k}`));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: not allowed`);
    }
  }
  if (typeOf(value) === 'array' && schema.items) {
    value.forEach((v, i) => errs.push(...schemaErrors(schema.items, v, `${path}[${i}]`)));
  }
  return errs;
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
  // Search filter/sort: shape + example in the description, never a gate (see page/block note
  // below). A model sent {"property": {"object": "page"}, ...}; a strict schema turned that into a
  // silent pre-call reject the model retried until the agent hit its recursion limit.
  const search = byName['API-post-search'].inputSchema.properties;
  assert.match(search.filter.description, /"property": "object", "value": "page"/);
  assert.match(search.sort.description, /"direction": "descending", "timestamp": "last_edited_time"/);
  for (const bad of [{ property: { object: 'page' }, value: 'page' }, { object: 'page' }, { value: 'pages' }, 'page']) {
    assert.deepStrictEqual(schemaErrors(byName['API-post-search'].inputSchema, { query: 'x', filter: bad }), [], JSON.stringify(bad));
  }
  // Page/block bodies: the schema shows the right shape but never rejects early. The agent runtime
  // (LangChain) validates tool input against inputSchema before the call and only tells the model
  // "did not match expected schema" — no detail, no tool frame. So: no format:uuid (32-hex IDs from
  // URLs are valid for Notion), no additionalProperties:false / nested required in page/block shapes.
  // Wrong shapes reach the executor, which repairs the common ones (testRequests) or returns
  // Notion's own detailed 400.
  const page = byName['API-post-page'].inputSchema;
  const good = {
    parent: { page_id: '4300ad3e-b82f-8072-905f-ff3aea489633' },
    properties: { title: { title: [{ text: { content: '제목' } }] } },
    children: [
      { object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: '본문' } }] } },
      { type: 'heading_2', heading_2: { rich_text: [{ text: { content: '소제목' } }] } },
      { type: 'to_do', to_do: { rich_text: [{ text: { content: '할 일' } }], checked: false } },
      { type: 'divider', divider: {} },
    ],
  };
  assert.deepStrictEqual(schemaErrors(page, good), []);
  const lenient = [
    { ...good, parent: { page_id: '4300ad3eb82f8072905fff3aea489633' } },
    { ...good, properties: { title: { title: [{ type: 'text', content: '제목' }] } } },
    { ...good, properties: { title: { title: [{ text: { type: 'text', content: '제목' } }] } } },
    { ...good, children: [{ type: 'paragraph', paragraph: { type: 'paragraph', rich_text: [] } }] },
    { ...good, properties: { title: { title: [{ type: '"text"', text: { content: 'x', link: null } }] } } },
    { parent: { database_id: good.parent.page_id }, properties: { 이름: { title: [] } } },
    { ...good, parent: '4300ad3eb82f8072905fff3aea489633' },
  ];
  for (const v of lenient) assert.deepStrictEqual(schemaErrors(page, v), [], JSON.stringify(v));
  for (const t of listed.tools) {
    assert.ok(!JSON.stringify(t.inputSchema).includes('"format":"uuid"'), `${t.name} has format:uuid`);
  }
  assert.ok(page.properties.children.items.properties.heading_2, 'block shape lists common types');
  assert.match(page.properties.children.description, /never put "type" inside/);
  assert.match(page.properties.properties.description, /"title" twice/);
  const append = byName['API-patch-block-children'].inputSchema;
  assert.deepStrictEqual(schemaErrors(append, { block_id: 'b1', children: good.children }), []);
  assert.deepStrictEqual(
    schemaErrors(byName['API-patch-page'].inputSchema, { page_id: 'p1', properties: good.properties }),
    [],
  );
  // Overrides never touch the generated table and reject unknown targets.
  const { TOOL_TABLE: generated } = require('./lib/tools');
  const { applySchemaOverrides } = require('./lib/schema-overrides');
  assert.ok(JSON.stringify(generated).includes('"format":"uuid"'), 'generated table keeps format:uuid; overrides strip it');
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

  // search filter/sort — wrong shapes repaired; unrepairable ones dropped (search both / default order).
  const fixes = [
    [{ property: { object: 'page' }, value: 'page' }, { property: 'object', value: 'page' }],
    [{ object: 'database' }, { property: 'object', value: 'database' }],
    [{ property: 'object', value: 'pages' }, { property: 'object', value: 'page' }],
    [{ value: 'page' }, { property: 'object', value: 'page' }],
    ['page', { property: 'object', value: 'page' }],
    [{ property: 'title', value: 'x' }, undefined],
  ];
  for (const [filter, want] of fixes) {
    await mcp.runTool({ tool: 'API-post-search', arguments: { query: 'q', filter, sort: { direction: 'desc', timestamp: 'last_edited_time' } } });
    const b = last(n.calls).body;
    assert.deepStrictEqual(b.filter, want, JSON.stringify(filter));
    assert.deepStrictEqual(b.sort, { direction: 'descending', timestamp: 'last_edited_time' });
  }
  await mcp.runTool({ tool: 'API-post-search', arguments: { query: 'q', sort: { timestamp: 'created_time' } } });
  assert.ok(!('sort' in last(n.calls).body), 'unrepairable sort dropped');

  // post page — common model mistakes (seen live with gemma, 2026-12-18) are repaired before Notion.
  const pg = await mcp.runTool({
    tool: 'API-post-page',
    arguments: {
      parent: { page_id: '"4300ad3eb82f8072905fff3aea489633"' },
      properties: { title: { title: [{ type: 'text', content: '제목' }] } },
      children: [
        { paragraph: { type: 'paragraph', rich_text: [{ text: { type: 'text', content: '본문' } }] } },
        { type: 'heading_2', properties: { title: [{ text: { content: '소제목' } }] } },
        { type: 'to_do', to_do: { rich_text: [{ type: '"text"', text: { content: '할 일', link: null } }], checked: false } },
        { type: 'bulleted_list_item', bulleted_list_item: { text: '항목' } },
        { type: 'divider', divider: {} },
      ],
    },
  });
  assert.strictEqual(pg.ok, true, JSON.stringify(pg));
  c = last(n.calls);
  assert.strictEqual(c.url.pathname, '/v1/pages');
  const rt = (content) => [{ type: 'text', text: { content } }];
  assert.deepStrictEqual(c.body, {
    parent: { page_id: '4300ad3eb82f8072905fff3aea489633' },
    properties: { title: { title: rt('제목') } },
    children: [
      { type: 'paragraph', paragraph: { rich_text: rt('본문') } },
      { type: 'heading_2', heading_2: { rich_text: rt('소제목') } },
      { type: 'to_do', to_do: { rich_text: [{ type: 'text', text: { content: '할 일', link: null } }], checked: false } },
      { type: 'bulleted_list_item', bulleted_list_item: { rich_text: rt('항목') } },
      { type: 'divider', divider: {} },
    ],
  });
  // Block body under properties.rich_text and link "null" (seen live 2026-12-18 — the model repeated
  // this exact call 5× on Notion's "heading_1.rich_text should be defined").
  await mcp.runTool({
    tool: 'API-post-page',
    arguments: {
      parent: { page_id: 'p' },
      properties: { title: { title: [{ text: { content: '메모', link: 'null' } }] } },
      children: [
        { type: 'heading_1', properties: { rich_text: [{ text: { content: '안건', link: 'null' }, type: 'text' }] } },
        { type: 'paragraph', paragraph: { rich_text: [{ text: { content: '링크', link: 'https://example.com' } }] } },
      ],
    },
  });
  assert.deepStrictEqual(last(n.calls).body, {
    parent: { page_id: 'p' },
    properties: { title: { title: rt('메모') } },
    children: [
      { type: 'heading_1', heading_1: { rich_text: rt('안건') } },
      { type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: '링크', link: { url: 'https://example.com' } } }] } },
    ],
  });
  // Serialization artifact (gemma tool-call parser, nested args): every string wrapped in quotes.
  // Unwrapped only when all text runs in the request are wrapped — a single quoted run stays.
  await mcp.runTool({
    tool: 'API-post-page',
    arguments: {
      parent: { page_id: '"4300ad3eb82f8072905fff3aea489633"' },
      properties: { title: { title: [{ text: { content: '"주간 회의 메모"' } }] } },
      children: [
        { bulleted_list_item: { rich_text: [{ text: { content: '"MCP 연결 점검"' } }] } },
        { paragraph: { rich_text: [{ text: { content: '"다음 회의: 금요일"' } }] } },
      ],
    },
  });
  assert.deepStrictEqual(last(n.calls).body, {
    parent: { page_id: '4300ad3eb82f8072905fff3aea489633' },
    properties: { title: { title: rt('주간 회의 메모') } },
    children: [
      { type: 'bulleted_list_item', bulleted_list_item: { rich_text: rt('MCP 연결 점검') } },
      { type: 'paragraph', paragraph: { rich_text: rt('다음 회의: 금요일') } },
    ],
  });
  await mcp.runTool({
    tool: 'API-post-page',
    arguments: {
      parent: { page_id: 'p' },
      properties: { title: { title: [{ text: { content: '인용 모음' } }] } },
      children: [{ quote: { rich_text: [{ text: { content: '"배움에는 끝이 없다"' } }] } }],
    },
  });
  assert.deepStrictEqual(last(n.calls).body.children[0].quote.rich_text, rt('"배움에는 끝이 없다"'));
  // Correct input is sent as is; unknown shapes are left for Notion's detailed 400.
  const okBody = {
    parent: { database_id: '4300ad3e-b82f-8072-905f-ff3aea489633' },
    properties: { 이름: { title: rt('행') }, 메모: { rich_text: [{ text: { content: 'x' }, annotations: { bold: true } }] }, 점수: { number: 3 } },
  };
  await mcp.runTool({ tool: 'API-post-page', arguments: JSON.parse(JSON.stringify(okBody)) });
  assert.deepStrictEqual(last(n.calls).body, {
    ...okBody,
    properties: { ...okBody.properties, 메모: { rich_text: [{ type: 'text', text: { content: 'x' }, annotations: { bold: true } }] } },
  });
  await mcp.runTool({ tool: 'API-patch-page', arguments: { page_id: 'p1', properties: { title: { title: [{ plain_text: '새 제목' }] } } } });
  assert.deepStrictEqual(last(n.calls).body, { properties: { title: { title: rt('새 제목') } } });
  await mcp.runTool({ tool: 'API-patch-block-children', arguments: { block_id: 'b1', children: [{ quote: { type: 'quote', rich_text: [{ content: '인용' }] } }] } });
  assert.deepStrictEqual(last(n.calls).body, { children: [{ type: 'quote', quote: { rich_text: rt('인용') } }] });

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
