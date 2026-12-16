'use strict';

const assert = require('assert');
const { factory } = require('./main');

const KEY = 'tvly-lab-secret-key';
const SECRETS = { tavily_api_key: KEY };
const CFG = { search_depth: 'basic', max_results: 10, extract_depth: 'basic', max_content_chars: 50 };

/** Fake api.tavily.com. Records every call; replies per path. */
function fakeTavily(overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body != null ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init.method || 'GET', url: u, headers: init.headers || {}, body });
    const reply = (status, json) => ({ ok: status < 400, status, async json() { return json; } });
    if (overrides.network) throw new Error('ECONNRESET');
    if (overrides.status) return reply(overrides.status, overrides.errorBody || { detail: { error: 'nope' } });
    switch (u.pathname) {
      case '/search':
        return reply(200, {
          query: body.query,
          answer: 'A short answer',
          images: ['https://img/1.png', { url: 'https://img/2.png', description: 'two' }],
          results: [
            {
              title: 'T1',
              url: 'https://a.example/1',
              content: 'snippet one',
              score: 0.9,
              published_date: '2026-12-01',
              raw_content: 'x'.repeat(200),
              favicon: 'https://a.example/favicon.ico',
            },
            { title: 'T2', url: 'https://b.example/2', content: 'snippet two', score: 0.5 },
          ],
          response_time: 1.2,
        });
      case '/extract':
        return reply(200, {
          results: [{ url: 'https://a.example/1', raw_content: 'y'.repeat(120), images: ['https://img/3.png'] }],
          failed_results: [{ url: 'https://bad.example', error: 'timeout' }],
        });
      case '/crawl':
        return reply(200, {
          base_url: 'https://docs.example',
          results: [{ url: 'https://docs.example/a', raw_content: 'z'.repeat(80) }, { url: 'https://docs.example/b', raw_content: 'short' }],
          response_time: 3,
        });
      case '/map':
        return reply(200, { base_url: 'https://docs.example', results: ['https://docs.example/a', 'https://docs.example/b'] });
      default:
        return reply(404, { detail: { error: `unexpected ${u.pathname}` } });
    }
  };
  return { fetchImpl, calls };
}

function lastCall(g) {
  return g.calls[g.calls.length - 1];
}

function assertAuth(call, path) {
  assert.strictEqual(call.method, 'POST');
  assert.strictEqual(call.url.origin, 'https://api.tavily.com');
  assert.strictEqual(call.url.pathname, path);
  assert.strictEqual(call.headers.authorization, `Bearer ${KEY}`);
  assert.strictEqual(call.headers['content-type'], 'application/json');
  assert.ok(!('api_key' in call.body), 'key goes in the Authorization header, not the body');
}

async function testListTools() {
  const listed = await factory({}, null).listTools();
  assert.strictEqual(listed.ok, true);
  assert.deepStrictEqual(listed.tools.map((t) => t.name), ['tavily-search', 'tavily-extract', 'tavily-crawl', 'tavily-map']);
  for (const t of listed.tools) assert.strictEqual(t.inputSchema.type, 'object');
  const search = listed.tools[0].inputSchema;
  assert.deepStrictEqual(search.required, ['query']);
  assert.deepStrictEqual(search.properties.search_depth.enum, ['basic', 'advanced']);
  assert.deepStrictEqual(search.properties.time_range.enum, ['day', 'week', 'month', 'year', 'd', 'w', 'm', 'y']);
  assert.ok(search.properties.country.enum.includes('south korea'));
  assert.strictEqual(search.properties.max_results.maximum, 20);
  assert.deepStrictEqual(listed.tools[1].inputSchema.required, ['urls']);
  assert.deepStrictEqual(listed.tools[2].inputSchema.required, ['url']);
  assert.ok(listed.tools[2].inputSchema.properties.categories.items.enum.includes('Documentation'));
  assert.ok(!('format' in listed.tools[3].inputSchema.properties), 'map has no extract format');
}

async function testSearch() {
  const g = fakeTavily();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);

  // Defaults come from cfg; unknown args are not forwarded; key never echoed.
  const r = await mcp.runTool({ tool: 'tavily-search', arguments: { query: 'aura', userId: 'u1', include_images: true } });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.tool, 'tavily-search');
  const c = lastCall(g);
  assertAuth(c, '/search');
  assert.deepStrictEqual(c.body, {
    query: 'aura',
    search_depth: 'basic',
    topic: 'general',
    max_results: 10,
    include_images: true,
  });
  assert.strictEqual(r.answer, 'A short answer');
  assert.strictEqual(r.count, 2);
  assert.deepStrictEqual(r.results[1], { title: 'T2', url: 'https://b.example/2', content: 'snippet two', score: 0.5 });
  assert.strictEqual(r.results[0].published_date, '2026-12-01');
  assert.strictEqual(r.results[0].favicon, 'https://a.example/favicon.ico');
  // raw_content truncated to cfg.max_content_chars.
  assert.strictEqual(r.results[0].raw_content.length, 50 + '…'.length);
  assert.strictEqual(r.results[0].raw_content_truncated, true);
  assert.deepStrictEqual(r.images, [{ url: 'https://img/1.png' }, { url: 'https://img/2.png', description: 'two' }]);
  assert.ok(!JSON.stringify(r).includes(KEY));

  // cfg defaults: advanced depth / 5 results (numbers may arrive as strings from cfg).
  const g2 = fakeTavily();
  await factory({ search_depth: 'advanced', max_results: '5', fetchImpl: g2.fetchImpl }, SECRETS).runTool({
    tool: 'tavily-search',
    arguments: { query: 'q' },
  });
  assert.strictEqual(lastCall(g2).body.search_depth, 'advanced');
  assert.strictEqual(lastCall(g2).body.max_results, 5);

  // No cfg at all → built-in defaults basic / 10.
  const g3 = fakeTavily();
  await factory({ fetchImpl: g3.fetchImpl }, SECRETS).runTool({ tool: 'tavily-search', arguments: { query: 'q' } });
  assert.strictEqual(lastCall(g3).body.search_depth, 'basic');
  assert.strictEqual(lastCall(g3).body.max_results, 10);

  // Explicit args override cfg; max_results clamped to 1..20; empty-string / empty-array defaults dropped.
  await mcp.runTool({
    tool: 'tavily-search',
    arguments: {
      query: 'q',
      search_depth: 'advanced',
      max_results: 99,
      country: '',
      start_date: '',
      include_domains: [],
      exclude_domains: ['spam.example'],
    },
  });
  let b = lastCall(g).body;
  assert.strictEqual(b.search_depth, 'advanced');
  assert.strictEqual(b.max_results, 20);
  assert.ok(!('country' in b) && !('start_date' in b) && !('include_domains' in b));
  assert.deepStrictEqual(b.exclude_domains, ['spam.example']);

  // country (case-insensitive) forces topic=general; days dropped unless topic=news.
  await mcp.runTool({ tool: 'tavily-search', arguments: { query: 'q', topic: 'news', country: 'South Korea', days: 7 } });
  b = lastCall(g).body;
  assert.strictEqual(b.topic, 'general');
  assert.strictEqual(b.country, 'south korea');
  assert.ok(!('days' in b));

  await mcp.runTool({ tool: 'tavily-search', arguments: { query: 'q', topic: 'news', days: '7' } });
  b = lastCall(g).body;
  assert.strictEqual(b.topic, 'news');
  assert.strictEqual(b.days, 7);

  // days + date range are mutually exclusive → days dropped; dates trimmed to YYYY-MM-DD; same day → start -1.
  await mcp.runTool({
    tool: 'tavily-search',
    arguments: { query: 'q', topic: 'news', days: 3, start_date: '2026-03-01T10:00:00Z', end_date: '2026-03-01' },
  });
  b = lastCall(g).body;
  assert.ok(!('days' in b));
  assert.strictEqual(b.start_date, '2026-02-28');
  assert.strictEqual(b.end_date, '2026-03-01');

  // Future start_date → both dates dropped. Unparseable date → dropped.
  await mcp.runTool({ tool: 'tavily-search', arguments: { query: 'q', start_date: '2999-01-01', end_date: '2999-02-01' } });
  b = lastCall(g).body;
  assert.ok(!('start_date' in b) && !('end_date' in b));
  await mcp.runTool({ tool: 'tavily-search', arguments: { query: 'q', end_date: 'last tuesday' } });
  assert.ok(!('end_date' in lastCall(g).body));

  // Booleans and time_range forwarded; include_answer opt-in.
  await mcp.runTool({
    tool: 'tavily-search',
    arguments: { query: 'q', time_range: 'week', include_raw_content: true, include_favicon: true, include_answer: true },
  });
  b = lastCall(g).body;
  assert.strictEqual(b.time_range, 'week');
  assert.strictEqual(b.include_raw_content, true);
  assert.strictEqual(b.include_favicon, true);
  assert.strictEqual(b.include_answer, true);
}

async function testExtract() {
  const g = fakeTavily();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);
  const r = await mcp.runTool({ tool: 'tavily-extract', arguments: { urls: ['https://a.example/1', 'https://bad.example'], format: 'text' } });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.tool, 'tavily-extract');
  const c = lastCall(g);
  assertAuth(c, '/extract');
  assert.deepStrictEqual(c.body, { urls: ['https://a.example/1', 'https://bad.example'], extract_depth: 'basic', format: 'text' });
  assert.strictEqual(r.count, 1);
  assert.strictEqual(r.results[0].url, 'https://a.example/1');
  assert.strictEqual(r.results[0].raw_content.length, 51);
  assert.strictEqual(r.results[0].raw_content_truncated, true);
  assert.deepStrictEqual(r.results[0].images, ['https://img/3.png']);
  assert.deepStrictEqual(r.failed_results, [{ url: 'https://bad.example', error: 'timeout' }]);

  // A single string URL is accepted; cfg.extract_depth default applies.
  await factory({ extract_depth: 'advanced', fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'tavily-extract',
    arguments: { urls: 'https://a.example/1' },
  });
  assert.deepStrictEqual(lastCall(g).body.urls, ['https://a.example/1']);
  assert.strictEqual(lastCall(g).body.extract_depth, 'advanced');
}

async function testCrawlAndMap() {
  const g = fakeTavily();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);
  const r = await mcp.runTool({
    tool: 'tavily-crawl',
    arguments: {
      url: 'https://docs.example',
      max_depth: 2,
      limit: '10',
      instructions: 'API docs only',
      select_paths: ['/docs/.*'],
      categories: ['Documentation'],
      allow_external: false,
    },
  });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assertAuth(lastCall(g), '/crawl');
  assert.deepStrictEqual(lastCall(g).body, {
    url: 'https://docs.example',
    max_depth: 2,
    limit: 10,
    instructions: 'API docs only',
    select_paths: ['/docs/.*'],
    allow_external: false,
    categories: ['Documentation'],
    extract_depth: 'basic',
  });
  assert.strictEqual(r.base_url, 'https://docs.example');
  assert.strictEqual(r.count, 2);
  assert.strictEqual(r.results[0].raw_content.length, 51);
  assert.deepStrictEqual(r.results[1], { url: 'https://docs.example/b', raw_content: 'short' });

  const m = await mcp.runTool({ tool: 'tavily-map', arguments: { url: 'https://docs.example', max_breadth: 5, format: 'text' } });
  assert.strictEqual(m.ok, true, JSON.stringify(m));
  assertAuth(lastCall(g), '/map');
  // format / extract_depth are not map parameters — not forwarded.
  assert.deepStrictEqual(lastCall(g).body, { url: 'https://docs.example', max_breadth: 5 });
  assert.deepStrictEqual(m, {
    ok: true,
    tool: 'tavily-map',
    base_url: 'https://docs.example',
    count: 2,
    urls: ['https://docs.example/a', 'https://docs.example/b'],
  });
}

async function testValidation() {
  const g = fakeTavily();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);
  const run = (tool, a) => mcp.runTool({ tool, arguments: a });

  assert.strictEqual((await run('tavily-search', {})).error, 'query_required');
  assert.strictEqual((await run('tavily-search', { query: '   ' })).error, 'query_required');
  assert.strictEqual((await run('tavily-extract', { urls: [] })).error, 'urls_required');
  assert.strictEqual((await run('tavily-crawl', {})).error, 'url_required');
  assert.strictEqual((await run('tavily-map', { url: '' })).error, 'url_required');

  const badDepth = await run('tavily-search', { query: 'q', search_depth: 'deep' });
  assert.strictEqual(badDepth.ok, false);
  assert.strictEqual(badDepth.error, 'invalid_argument');
  assert.strictEqual(badDepth.field, 'search_depth');
  assert.deepStrictEqual(badDepth.allowed, ['basic', 'advanced']);
  assert.strictEqual((await run('tavily-search', { query: 'q', topic: 'sports' })).field, 'topic');
  assert.strictEqual((await run('tavily-search', { query: 'q', time_range: 'decade' })).field, 'time_range');
  assert.strictEqual((await run('tavily-search', { query: 'q', country: 'atlantis' })).field, 'country');
  assert.strictEqual((await run('tavily-extract', { urls: ['https://x'], format: 'html' })).field, 'format');
  assert.strictEqual((await run('tavily-crawl', { url: 'https://x', extract_depth: 'max' })).field, 'extract_depth');
  assert.strictEqual((await run('tavily-map', { url: 'https://x', categories: ['Blog', 'Nope'] })).field, 'categories');
  assert.strictEqual((await run('tavily-crawl', { url: 'https://x', max_depth: 0 })).field, 'max_depth');
  assert.strictEqual((await run('tavily-search', { query: 'q', max_results: 'many' })).field, 'max_results');
  assert.strictEqual(g.calls.length, 0, 'validation errors never reach Tavily');

  // A bad admin default falls back to the built-in default instead of failing every call.
  const g2 = fakeTavily();
  await factory({ search_depth: 'turbo', max_results: 'x', fetchImpl: g2.fetchImpl }, SECRETS).runTool({
    tool: 'tavily-search',
    arguments: { query: 'q' },
  });
  assert.strictEqual(lastCall(g2).body.search_depth, 'basic');
  assert.strictEqual(lastCall(g2).body.max_results, 10);
}

async function testErrors() {
  // ctx.input alias.
  const g = fakeTavily();
  const viaInput = await factory({ fetchImpl: g.fetchImpl }, SECRETS).runTool({ tool: 'tavily-map', input: { url: 'https://x' } });
  assert.strictEqual(viaInput.ok, true);

  const noKey = await factory({ fetchImpl: g.fetchImpl }, null).runTool({ tool: 'tavily-search', arguments: { query: 'q' } });
  assert.deepStrictEqual(noKey, { ok: false, error: 'secrets_unresolved', missing: ['tavily_api_key'] });
  const blankKey = await factory({ fetchImpl: g.fetchImpl }, { tavily_api_key: '  ' }).runTool({
    tool: 'tavily-search',
    arguments: { query: 'q' },
  });
  assert.strictEqual(blankKey.error, 'secrets_unresolved');
  // The key is a secret only — a plain cfg value is ignored.
  const cfgKey = await factory({ tavily_api_key: KEY, fetchImpl: g.fetchImpl }, {}).runTool({
    tool: 'tavily-search',
    arguments: { query: 'q' },
  });
  assert.strictEqual(cfgKey.error, 'secrets_unresolved');

  const unknown = await factory({}, SECRETS).runTool({ tool: 'tavily_search', arguments: {} });
  assert.deepStrictEqual(unknown, { ok: false, error: 'unknown_tool', tool: 'tavily_search' });
  // unknown_tool wins over missing secrets.
  assert.strictEqual((await factory({}, null).runTool({ tool: 'nope' })).error, 'unknown_tool');

  for (const [status, message] of [
    [401, 'Invalid API key'],
    [429, 'Usage limit exceeded'],
  ]) {
    const e = fakeTavily({ status });
    const r = await factory({ fetchImpl: e.fetchImpl }, SECRETS).runTool({ tool: 'tavily-search', arguments: { query: 'q' } });
    assert.deepStrictEqual(r, { ok: false, error: 'upstream_error', status, message });
  }
  // Tavily error body { detail: { error } } surfaces as message, with the key scrubbed.
  const e400 = fakeTavily({ status: 400, errorBody: { detail: { error: `bad request for ${KEY}` } } });
  const r400 = await factory({ fetchImpl: e400.fetchImpl }, SECRETS).runTool({ tool: 'tavily-crawl', arguments: { url: 'https://x' } });
  assert.strictEqual(r400.error, 'upstream_error');
  assert.strictEqual(r400.status, 400);
  assert.ok(r400.message.startsWith('bad request for'));
  assert.ok(!JSON.stringify(r400).includes(KEY), 'key must not leak into errors');

  const net = fakeTavily({ network: true });
  const rn = await factory({ fetchImpl: net.fetchImpl }, SECRETS).runTool({ tool: 'tavily-extract', arguments: { urls: ['https://x'] } });
  assert.deepStrictEqual(rn, { ok: false, error: 'upstream_error', status: 0, message: 'network_error' });
}

async function main() {
  await testListTools();
  await testSearch();
  await testExtract();
  await testCrawlAndMap();
  await testValidation();
  await testErrors();
  console.log('mcp_connectors/tavily selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
