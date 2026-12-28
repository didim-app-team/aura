'use strict';

const assert = require('assert');
const { factory } = require('./main');
const { SERVICES } = require('./lib/naver-search');

async function main() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          total: 1,
          start: 1,
          display: 1,
          items: [{ title: 'Aura <b>MCP</b>', link: 'https://example.com', description: 'demo' }],
        };
      },
    };
  };

  const mcp = factory(
    { service: 'news', display: 5, fetchImpl },
    { client_id: 'id-lab', client_secret: 'sec-lab' },
  );

  const listed = await mcp.listTools();
  assert.strictEqual(listed.ok, true);
  assert.ok(listed.tools.some((t) => t.name === 'naver_search'));
  const tool = listed.tools.find((t) => t.name === 'naver_search');
  assert.ok(tool.inputSchema && tool.inputSchema.properties.query);

  const ran = await mcp.runTool({
    tool: 'naver_search',
    input: { query: 'aura mcp', sort: 'date' },
  });
  assert.strictEqual(ran.ok, true);
  assert.strictEqual(ran.tag, 'scaffold-mcp');
  assert.strictEqual(ran.tool, 'naver_search');
  assert.strictEqual(ran.service, 'news');
  assert.strictEqual(ran.total, 1);
  assert.strictEqual(ran.items.length, 1);
  assert.strictEqual(ran.items[0].title, 'Aura MCP');
  assert.strictEqual(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/naverapihub\.apigw\.ntruss\.com\/search\/v1\/news\?/);
  assert.match(calls[0].url, /query=aura/);
  assert.strictEqual(calls[0].init.headers['X-NCP-APIGW-API-KEY-ID'], 'id-lab');
  assert.strictEqual(calls[0].init.headers['X-NCP-APIGW-API-KEY'], 'sec-lab');

  const missing = await factory({ fetchImpl }, null).runTool({
    tool: 'naver_search',
    input: { query: 'x' },
  });
  assert.strictEqual(missing.ok, false);
  assert.strictEqual(missing.error, 'secrets_unresolved');

  const badTool = await mcp.runTool({ tool: 'nope', input: {} });
  assert.strictEqual(badTool.ok, false);
  assert.strictEqual(badTool.error, 'unknown_tool');

  // API HUB has no book/shop/doc search: refused here, no request is sent.
  const gone = await mcp.runTool({ tool: 'naver_search', input: { query: 'x', service: 'shop' } });
  assert.strictEqual(gone.error, 'service_invalid');
  assert.strictEqual(calls.length, 1);

  // The API's reason reaches the caller (e.g. a search type not enabled for the Application).
  const refuse = (body) =>
    factory(
      { fetchImpl: async () => ({ ok: false, status: 401, json: async () => body }) },
      { client_id: 'a', client_secret: 'b' },
    ).runTool({ tool: 'naver_search', input: { query: 'x' } });
  assert.deepStrictEqual(await refuse({ error: { errorCode: 401, message: 'not enabled' } }), {
    ok: false, error: 'upstream_error', status: 401, service: 'webkr', message: 'not enabled',
  });
  assert.strictEqual((await refuse({ errorCode: 'SE01', errorMessage: 'bad query' })).message, 'bad query');
  assert.strictEqual((await refuse(null)).message, undefined);

  const options = require('./config.schema.json').find((i) => i.name === 'service').options;
  assert.deepStrictEqual([...options].sort(), [...SERVICES].sort());

  const noQuery = await mcp.runTool({ tool: 'naver_search', input: {} });
  assert.strictEqual(noQuery.ok, false);
  assert.strictEqual(noQuery.error, 'query_required');

  console.log('mcp-nodejs scaffold selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
