'use strict';

const assert = require('assert');
const {
  listFavorites,
  putFavorite,
  deleteFavorite,
  principalFromHeaders,
} = require('./favorites');

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MCP_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const MISSING = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function createStore() {
  const sources = [
    { id: AGENT_ID, tenant_id: TENANT, kind: 'agent' },
    { id: MCP_ID, tenant_id: TENANT, kind: 'mcp' },
  ];
  const favorites = [];
  let guc = null;

  const client = {
    favorites,
    sources,
    async query(text, params = []) {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
        if (text === 'ROLLBACK' || text === 'COMMIT') guc = null;
        return { rows: [] };
      }
      if (/set_config\('app\.tenant_id'/.test(text)) {
        guc = params[0];
        return { rows: [{ set_config: params[0] }] };
      }
      if (/FROM source_meta/.test(text) && /LIMIT 1/.test(text)) {
        assert.strictEqual(guc, TENANT);
        const row = sources.find((s) => s.id === params[1] && s.tenant_id === params[0]);
        return { rows: row ? [{ id: row.id, kind: row.kind }] : [] };
      }
      if (/INSERT INTO control_favorites/.test(text)) {
        assert.strictEqual(guc, TENANT);
        const [tenantId, principalId, sourceMetaId] = params;
        const exists = favorites.find(
          (f) => f.principal_id === principalId && f.source_meta_id === sourceMetaId
        );
        if (exists) return { rows: [] };
        const row = {
          tenant_id: tenantId,
          principal_id: principalId,
          source_meta_id: sourceMetaId,
          created_at: new Date().toISOString(),
        };
        favorites.push(row);
        return {
          rows: [{ source_meta_id: sourceMetaId, created_at: row.created_at }],
        };
      }
      if (/FROM control_favorites/.test(text) && /ORDER BY created_at DESC/.test(text)) {
        assert.strictEqual(guc, TENANT);
        const [tenantId, principalId] = params;
        const rows = favorites
          .filter((f) => f.tenant_id === tenantId && f.principal_id === principalId)
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
          .map((f) => ({
            source_meta_id: f.source_meta_id,
            created_at: f.created_at,
          }));
        return { rows };
      }
      if (/DELETE FROM control_favorites/.test(text)) {
        assert.strictEqual(guc, TENANT);
        const [tenantId, principalId, sourceMetaId] = params;
        for (let i = favorites.length - 1; i >= 0; i--) {
          const f = favorites[i];
          if (
            f.tenant_id === tenantId &&
            f.principal_id === principalId &&
            f.source_meta_id === sourceMetaId
          ) {
            favorites.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return client;
}

async function main() {
  assert.strictEqual(
    principalFromHeaders({ 'x-aura-principal-id': 'u1' }),
    'u1'
  );

  const client = createStore();

  const noPrincipal = await listFavorites(client, TENANT, '');
  assert.strictEqual(noPrincipal.status, 400);
  assert.strictEqual(noPrincipal.body.error, 'principal_id_required');

  const empty = await listFavorites(client, TENANT, 'alice');
  assert.strictEqual(empty.status, 200);
  assert.deepStrictEqual(empty.body.favorites, []);

  const missing = await putFavorite(client, TENANT, 'alice', MISSING);
  assert.strictEqual(missing.status, 404);

  const mcp = await putFavorite(client, TENANT, 'alice', MCP_ID);
  assert.strictEqual(mcp.status, 400);
  assert.strictEqual(mcp.body.error, 'source_not_agent');

  const star = await putFavorite(client, TENANT, 'alice', AGENT_ID);
  assert.strictEqual(star.status, 200);
  assert.strictEqual(star.body.favorite, true);
  assert.strictEqual(star.body.source_meta_id, AGENT_ID);
  assert.strictEqual(client.favorites.length, 1);

  const again = await putFavorite(client, TENANT, 'alice', AGENT_ID);
  assert.strictEqual(again.status, 200);
  assert.strictEqual(client.favorites.length, 1);

  await putFavorite(client, TENANT, 'bob', AGENT_ID);
  const aliceList = await listFavorites(client, TENANT, 'alice');
  assert.strictEqual(aliceList.body.favorites.length, 1);
  const bobList = await listFavorites(client, TENANT, 'bob');
  assert.strictEqual(bobList.body.favorites.length, 1);

  const unstar = await deleteFavorite(client, TENANT, 'alice', AGENT_ID);
  assert.strictEqual(unstar.status, 200);
  assert.strictEqual(unstar.body.favorite, false);
  const after = await listFavorites(client, TENANT, 'alice');
  assert.strictEqual(after.body.favorites.length, 0);
  assert.strictEqual((await listFavorites(client, TENANT, 'bob')).body.favorites.length, 1);

  console.log('favorites.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
