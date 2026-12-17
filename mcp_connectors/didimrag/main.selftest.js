'use strict';

const assert = require('assert');
const { factory } = require('./main');

const ENGINE = 'http://didimrag-engine.didimrag.svc.cluster.local:48082';
const STORES = 'tb_edu_vct_data: 교육 자료\n  tb_vector_didim_hrm : 인사 규정  \n\n# 주석은 무시\nbad-name: 형식 위반\ntb_vector_demo';
const CFG = { engine_url: ENGINE, allowed_stores: STORES, top_k: 5, rerank: false, full_text: true, max_content_chars: 60 };
const TOKEN = 'engine-lab-token';

const CONTENT = (seq, sim) => ({
  data_cfg_id: 'D1',
  data_nm: 'npu_appliance_test2.pdf',
  grid_content_list: [],
  similarity: sim,
  content_seq: seq,
  content: `chunk ${seq}`,
});

/** Fake DidimRAG engine. Records every call; replies like POST /retrieve. */
function fakeEngine(overrides = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const body = init.body != null ? JSON.parse(String(init.body)) : null;
    calls.push({ method: init.method || 'GET', url: u, headers: init.headers || {}, body });
    const reply = (status, json) => ({ ok: status < 400, status, async json() { return json; } });
    if (overrides.network) throw new Error('ECONNREFUSED');
    if (overrides.status) return reply(overrides.status, overrides.errorBody || { detail: 'boom' });
    if (overrides.json !== undefined) return reply(200, overrides.json);
    if (u.pathname !== '/retrieve') return reply(404, { detail: 'Not Found' });
    return reply(200, {
      result: {
        vector_search: {
          contents: [CONTENT(1, 0.91), CONTENT(2, 0.72)],
          formatted_content: `<RAG검색결과>\n${'본문'.repeat(50)}\n</RAG검색결과>`,
        },
      },
      success: true,
      message: null,
    });
  };
  return { fetchImpl, calls };
}

async function testListTools() {
  const { tools } = await factory(CFG, {}).listTools();
  assert.strictEqual(tools.length, 1);
  const t = tools[0];
  // Same name and required arg as the original jar, so existing agent prompts keep working.
  assert.strictEqual(t.name, 'search_additional_document');
  assert.deepStrictEqual(t.inputSchema.required, ['keywords']);
  assert.strictEqual(t.inputSchema.properties.keywords.type, 'string');
  // Stores come from the admin list: valid names only, with their labels in the description.
  const stores = t.inputSchema.properties.stores;
  assert.deepStrictEqual(stores.items.enum, ['tb_edu_vct_data', 'tb_vector_didim_hrm', 'tb_vector_demo']);
  assert.ok(stores.description.includes('tb_edu_vct_data: 교육 자료'));
  assert.ok(stores.description.includes('tb_vector_didim_hrm: 인사 규정'));
  assert.ok(!JSON.stringify(t).includes('bad-name'));

  // No usable store → the tool is still listed, without a stores argument.
  const { tools: bare } = await factory({ engine_url: ENGINE }, {}).listTools();
  assert.strictEqual(bare[0].name, 'search_additional_document');
  assert.strictEqual(bare[0].inputSchema.properties.stores, undefined);
}

async function testSearch() {
  const g = fakeEngine();
  const r = await factory({ ...CFG, fetchImpl: g.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: ' BLUE-HERON-42 ', stores: ['tb_edu_vct_data'] },
  });
  assert.strictEqual(g.calls.length, 1);
  const c = g.calls[0];
  assert.strictEqual(c.method, 'POST');
  assert.strictEqual(String(c.url), `${ENGINE}/retrieve`);
  assert.strictEqual(c.headers['content-type'], 'application/json');
  assert.strictEqual(c.headers.authorization, undefined, 'no token → no Authorization header');
  assert.deepStrictEqual(c.body, {
    messages: [{ role: 'user', content: 'BLUE-HERON-42' }],
    search_store: ['tb_edu_vct_data'],
    full_text: true,
    rerank: false,
    top_k: 5,
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.tool, 'search_additional_document');
  assert.strictEqual(r.keywords, 'BLUE-HERON-42');
  assert.deepStrictEqual(r.stores, ['tb_edu_vct_data']);
  assert.strictEqual(r.count, 2);
  assert.strictEqual(r.formatted_content.length, 61, 'cut at max_content_chars + ellipsis');
  assert.strictEqual(r.formatted_content_truncated, true);
  assert.deepStrictEqual(r.sources, [
    { data_nm: 'npu_appliance_test2.pdf', content_seq: 1, similarity: 0.91 },
    { data_nm: 'npu_appliance_test2.pdf', content_seq: 2, similarity: 0.72 },
  ]);

  // stores omitted → every allowed store (the jar sent [] and found nothing).
  const g2 = fakeEngine();
  await factory({ ...CFG, fetchImpl: g2.fetchImpl }, { engine_token: TOKEN }).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.deepStrictEqual(g2.calls[0].body.search_store, ['tb_edu_vct_data', 'tb_vector_didim_hrm', 'tb_vector_demo']);
  assert.strictEqual(g2.calls[0].headers.authorization, `Bearer ${TOKEN}`);

  // Trailing slash in engine_url · admin defaults when cfg is blank or out of range.
  const g3 = fakeEngine();
  await factory(
    { engine_url: `${ENGINE}/`, allowed_stores: 'tb_vector_demo', top_k: 999, max_content_chars: 'x', fetchImpl: g3.fetchImpl },
    {},
  ).runTool({ tool: 'search_additional_document', input: { keywords: 'q' } });
  assert.strictEqual(String(g3.calls[0].url), `${ENGINE}/retrieve`);
  assert.deepStrictEqual(g3.calls[0].body, {
    messages: [{ role: 'user', content: 'q' }],
    search_store: ['tb_vector_demo'],
    full_text: true,
    rerank: false,
    top_k: 10,
  });
}

async function testEmpty() {
  // Engine replies with no hits ...
  const empty = fakeEngine({
    json: { result: { vector_search: { contents: [], formatted_content: '<RAG검색결과>\n</RAG검색결과>' } }, success: true },
  });
  const r = await factory({ ...CFG, fetchImpl: empty.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.deepStrictEqual(r, {
    ok: true,
    tool: 'search_additional_document',
    keywords: 'q',
    stores: ['tb_edu_vct_data', 'tb_vector_didim_hrm', 'tb_vector_demo'],
    count: 0,
    message: 'no document found',
  });
  // ... or with result {} (the engine's answer for an unknown store).
  const unknown = fakeEngine({ json: { result: {}, success: true, message: null } });
  const r2 = await factory({ ...CFG, fetchImpl: unknown.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.strictEqual(r2.count, 0);
  assert.strictEqual(r2.message, 'no document found');
  // success:false is an engine error, not "no document".
  const failed = fakeEngine({ json: { result: {}, success: false, message: 'store error' } });
  const r3 = await factory({ ...CFG, fetchImpl: failed.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.deepStrictEqual(r3, { ok: false, error: 'upstream_error', status: 200, message: 'store error' });
}

async function testValidation() {
  const g = fakeEngine();
  const run = (args, cfg = CFG) =>
    factory({ ...cfg, fetchImpl: g.fetchImpl }, {}).runTool({ tool: 'search_additional_document', arguments: args });

  assert.deepStrictEqual(await run({}), { ok: false, error: 'invalid_args', field: 'keywords', message: 'keywords is required' });
  assert.strictEqual((await run({ keywords: '   ' })).field, 'keywords');
  assert.strictEqual((await run({ keywords: 'x'.repeat(2001) })).field, 'keywords');
  assert.deepStrictEqual(await run({ keywords: 'q', stores: ['tb_vct_data'] }), {
    ok: false,
    error: 'invalid_args',
    field: 'stores',
    message: 'store not allowed: tb_vct_data',
  });
  assert.strictEqual((await run({ keywords: 'q', stores: 'tb_vector_demo' })).field, 'stores');
  // An empty stores list means "all allowed", like omitting it.
  assert.strictEqual((await run({ keywords: 'q', stores: [] })).ok, true);
  assert.strictEqual(g.calls.length, 1, 'rejected calls never reach the engine');

  // Admin config missing → clear errors, before any network call.
  assert.deepStrictEqual(await run({ keywords: 'q' }, { allowed_stores: 'tb_vector_demo' }), {
    ok: false,
    error: 'config_missing',
    missing: ['engine_url'],
  });
  assert.deepStrictEqual(await run({ keywords: 'q' }, { engine_url: 'ftp://x' }), {
    ok: false,
    error: 'config_missing',
    missing: ['engine_url'],
  });
  assert.deepStrictEqual(await run({ keywords: 'q' }, { engine_url: ENGINE, allowed_stores: '# none' }), {
    ok: false,
    error: 'config_missing',
    missing: ['allowed_stores'],
  });
  assert.strictEqual(g.calls.length, 1);
}

async function testErrors() {
  const unknown = await factory(CFG, {}).runTool({ tool: 'search', arguments: {} });
  assert.deepStrictEqual(unknown, { ok: false, error: 'unknown_tool', tool: 'search' });

  // The token is a secret only — a plain cfg value is ignored.
  const g = fakeEngine();
  await factory({ ...CFG, engine_token: TOKEN, fetchImpl: g.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.strictEqual(g.calls[0].headers.authorization, undefined);

  const e401 = fakeEngine({ status: 401 });
  const r401 = await factory({ ...CFG, fetchImpl: e401.fetchImpl }, { engine_token: TOKEN }).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.deepStrictEqual(r401, { ok: false, error: 'upstream_error', status: 401, message: 'Unauthorized' });

  // FastAPI 422 body { detail: [...] } and plain { detail } surface as message, token scrubbed.
  const e422 = fakeEngine({ status: 422, errorBody: { detail: [{ msg: 'field required', loc: ['body', 'messages'] }] } });
  const r422 = await factory({ ...CFG, fetchImpl: e422.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.strictEqual(r422.status, 422);
  assert.strictEqual(r422.message, 'field required');
  const e500 = fakeEngine({ status: 500, errorBody: { detail: `bad token ${TOKEN}` } });
  const r500 = await factory({ ...CFG, fetchImpl: e500.fetchImpl }, { engine_token: TOKEN }).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.strictEqual(r500.status, 500);
  assert.ok(!JSON.stringify(r500).includes(TOKEN), 'token must not leak into errors');

  const net = fakeEngine({ network: true });
  const rn = await factory({ ...CFG, fetchImpl: net.fetchImpl }, {}).runTool({
    tool: 'search_additional_document',
    arguments: { keywords: 'q' },
  });
  assert.deepStrictEqual(rn, { ok: false, error: 'upstream_error', status: 0, message: 'network_error' });
}

async function main() {
  await testListTools();
  await testSearch();
  await testEmpty();
  await testValidation();
  await testErrors();
  console.log('mcp_connectors/didimrag selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
