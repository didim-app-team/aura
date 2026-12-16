'use strict';

const assert = require('assert');
const { createMemorySecretsStore } = require('./secrets-store');
const ia = require('./inputs-admin');

const T = '11111111-1111-4111-8111-111111111111';
const PLAT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
process.env.AURA_PLATFORM_TENANT_ID = PLAT;
delete process.env.AURA_ACL_ENFORCE;

function fakeDb() {
  const db = { sources: [], secrets: [], bindings: [], audits: [], acl: [] };
  let guc = null;
  db.client = {
    async query(text, p = []) {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
      if (/set_config\('app\.tenant_id'/.test(text)) {
        guc = p[0];
        return { rows: [] };
      }
      const tenantGuard = () => assert.strictEqual(guc, p[0], `GUC ${guc} vs ${p[0]}: ${text}`);
      if (/FROM source_meta/.test(text)) {
        tenantGuard();
        const rows = db.sources
          .filter((s) => s.tenant_id === p[0] && s.kind === p[1] && s.name === p[2] && s.status === 'active')
          .filter((s) => p[3] == null || s.version === p[3])
          .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return { rows: rows.slice(0, 1) };
      }
      if (/FROM control_source_acl/.test(text)) {
        return { rows: db.acl.filter((r) => p[0].includes(r.source_meta_id)) };
      }
      if (/FROM control_group_members/.test(text)) return { rows: [] };
      if (/INSERT INTO control_audit/.test(text)) {
        tenantGuard();
        db.audits.push({ actor: p[1], action: p[2], resource_id: p[4] });
        return { rows: [] };
      }
      if (/INSERT INTO control_user_secrets/.test(text)) {
        assert.strictEqual(guc, p[1]);
        if (db.secrets.some((s) => s.tenant_id === p[1] && s.principal_id === p[2] && s.name === p[3])) {
          const e = new Error('dup');
          e.code = '23505';
          throw e;
        }
        const row = { id: p[0], tenant_id: p[1], principal_id: p[2], name: p[3], description: p[4], k8s_name: p[5], created_at: 'now', updated_at: 'now' };
        db.secrets.push(row);
        return { rows: [{ id: row.id, name: row.name, description: row.description, created_at: 'now', updated_at: 'now' }] };
      }
      if (/FROM control_user_secrets/.test(text) && /AND id = \$3/.test(text)) {
        tenantGuard();
        return { rows: db.secrets.filter((s) => s.tenant_id === p[0] && s.principal_id === p[1] && s.id === p[2]) };
      }
      if (/FROM control_user_secrets/.test(text)) {
        tenantGuard();
        return { rows: db.secrets.filter((s) => s.tenant_id === p[0] && s.principal_id === p[1]) };
      }
      if (/UPDATE control_user_secrets/.test(text)) {
        const s = db.secrets.find((x) => x.tenant_id === p[0] && x.principal_id === p[1] && x.id === p[2]);
        if (p[3]) s.name = p[3];
        if (p[4]) s.description = p[5];
        return { rows: [{ id: s.id, name: s.name, description: s.description }] };
      }
      if (/DELETE FROM control_user_secrets/.test(text)) {
        db.secrets = db.secrets.filter((x) => !(x.tenant_id === p[0] && x.principal_id === p[1] && x.id === p[2]));
        return { rows: [] };
      }
      if (/FROM control_input_bindings/.test(text) && /user_secret_id = \$3/.test(text) && /DELETE/.test(text)) {
        db.bindings = db.bindings.filter((b) => !(b.tenant_id === p[0] && b.principal_id === p[1] && b.user_secret_id === p[2]));
        return { rows: [] };
      }
      if (/DELETE FROM control_input_bindings/.test(text)) {
        db.bindings = db.bindings.filter(
          (b) => !(b.tenant_id === p[0] && b.principal_id === p[1] && b.kind === p[2] && b.source_name === p[3] && b.input_name === p[4])
        );
        return { rows: [] };
      }
      if (/INSERT INTO control_input_bindings/.test(text)) {
        tenantGuard();
        db.bindings = db.bindings.filter(
          (b) => !(b.tenant_id === p[0] && b.principal_id === p[1] && b.kind === p[2] && b.source_name === p[3] && b.input_name === p[4])
        );
        db.bindings.push({ tenant_id: p[0], principal_id: p[1], kind: p[2], source_name: p[3], input_name: p[4], user_secret_id: p[5], value: p[6] });
        return { rows: [] };
      }
      if (/FROM control_input_bindings/.test(text) && /user_secret_id = \$3/.test(text)) {
        return { rows: db.bindings.filter((b) => b.tenant_id === p[0] && b.principal_id === p[1] && b.user_secret_id === p[2]) };
      }
      if (/FROM control_input_bindings/.test(text) && /user_secret_id IS NOT NULL/.test(text)) {
        return { rows: db.bindings.filter((b) => b.tenant_id === p[0] && b.principal_id === p[1] && b.user_secret_id) };
      }
      if (/FROM control_input_bindings/.test(text)) {
        tenantGuard();
        return {
          rows: db.bindings.filter((b) => b.tenant_id === p[0] && b.principal_id === p[1] && b.kind === p[2] && b.source_name === p[3]),
        };
      }
      throw new Error(`unexpected: ${text}`);
    },
  };
  return db;
}

const NOTION_INPUTS = [
  { name: 'api_base', type: 'url', required: true },
  { name: 'notion_token', label: 'Notion 토큰', type: 'string', secret: true, required: true, user_editable: true },
  { name: 'root_page_id', type: 'string', user_editable: true },
  { name: 'region', type: 'select', options: ['us', 'eu'], user_editable: true },
];

(async () => {
  const db = fakeDb();
  const store = createMemorySecretsStore({}, { namespace: 'aura-mcp-secrets' });
  db.sources.push({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', tenant_id: T, kind: 'mcp', name: 'notion', version: '1', status: 'active', created_at: '1',
    config: { api_base: 'https://api.notion.com', region: 'us' }, inputs: NOTION_INPUTS, secret_refs: null,
  });
  db.sources.push({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', tenant_id: T, kind: 'agent', name: 'helper', version: '1', status: 'active', created_at: '1',
    config: { tools: [{ server: 'notion', version: '1' }, { server: 'search', version: '1' }] }, inputs: null, secret_refs: null,
  });
  // Platform global MCP with personal input (no own-tenant copy).
  db.sources.push({
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', tenant_id: PLAT, kind: 'mcp', name: 'search', version: '1', status: 'active', created_at: '1',
    config: {}, inputs: [{ name: 'key', type: 'string', secret: true, required: true, user_editable: true }], secret_refs: null,
  });
  db.acl.push({ source_meta_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', resource_kind: 'mcp', visibility: 'global' });

  // ── Personal secrets ──
  const created = await ia.createMySecret(db.client, store, T, 'alice', { name: '내 Notion 토큰', value: 'secret_alice' });
  assert.strictEqual(created.status, 201);
  const sid = created.body.secret.id;
  assert.ok(!JSON.stringify(created.body).includes('secret_alice'));
  const k8sName = db.secrets[0].k8s_name;
  assert.match(k8sName, /^aus-[0-9a-f]{24}$/);
  assert.deepStrictEqual(store._peek(k8sName), { value: 'secret_alice' });
  const meta = await store.meta(k8sName);
  assert.strictEqual(meta.labels[ia.SCOPE_LABEL], 'personal');
  assert.strictEqual(meta.labels[ia.PRINCIPAL_LABEL], ia.principalHash(T, 'alice'));

  assert.strictEqual((await ia.createMySecret(db.client, store, T, 'alice', { name: '내 Notion 토큰', value: 'x' })).status, 409);
  assert.strictEqual((await ia.createMySecret(db.client, store, T, 'alice', { name: '', value: 'x' })).status, 400);
  assert.strictEqual((await ia.createMySecret(db.client, store, T, 'alice', { name: 'n', value: '' })).status, 400);
  assert.strictEqual((await store.list()).length, 1, 'failed create leaves no orphan Secret');

  const bob = await ia.createMySecret(db.client, store, T, 'bob', { name: 'bob key', value: 'secret_bob' });
  const bobId = bob.body.secret.id;

  // Rotate (value) keeps name; other principal cannot touch it.
  assert.strictEqual((await ia.updateMySecret(db.client, store, T, 'alice', sid, { value: 'secret_alice2' })).status, 200);
  assert.deepStrictEqual(store._peek(k8sName), { value: 'secret_alice2' });
  assert.strictEqual((await ia.updateMySecret(db.client, store, T, 'bob', sid, { value: 'hijack' })).status, 404);

  // ── Bindings ──
  const view0 = await ia.getMyInputs(db.client, T, 'alice', 'mcp', 'notion');
  assert.strictEqual(view0.status, 200);
  assert.deepStrictEqual(view0.body.items.map((i) => i.name), ['notion_token', 'root_page_id', 'region']);
  const region = view0.body.items.find((i) => i.name === 'region');
  assert.strictEqual(region.admin_value_set, true);
  assert.strictEqual(region.admin_value, 'us');
  assert.strictEqual(view0.body.items[0].admin_value_set, false);

  const put = await ia.putMyInputs(db.client, T, 'alice', 'mcp', 'notion', {
    bindings: { notion_token: { user_secret_id: sid }, root_page_id: { value: 'p-1' } },
  });
  assert.strictEqual(put.status, 200);
  assert.deepStrictEqual(put.body.items[0].binding, { user_secret_id: sid });
  assert.deepStrictEqual(put.body.items[1].binding, { value: 'p-1' });

  // Locked item / unknown / bad value / someone else's secret.
  assert.strictEqual(
    (await ia.putMyInputs(db.client, T, 'alice', 'mcp', 'notion', { bindings: { api_base: { value: 'https://evil' } } })).body.error,
    'input_not_editable'
  );
  assert.strictEqual(
    (await ia.putMyInputs(db.client, T, 'alice', 'mcp', 'notion', { bindings: { nope: { value: 'x' } } })).body.error,
    'input_unknown'
  );
  assert.strictEqual(
    (await ia.putMyInputs(db.client, T, 'alice', 'mcp', 'notion', { bindings: { region: { value: 'kr' } } })).body.error,
    'input_value_invalid'
  );
  const before = db.bindings.length;
  const stolen = await ia.putMyInputs(db.client, T, 'alice', 'mcp', 'notion', {
    bindings: { root_page_id: { value: 'p-2' }, notion_token: { user_secret_id: bobId } },
  });
  assert.strictEqual(stolen.status, 403);
  assert.strictEqual(stolen.body.error, 'secret_forbidden');
  assert.strictEqual(db.bindings.find((b) => b.input_name === 'root_page_id').value, JSON.stringify('p-1'));
  assert.strictEqual(db.bindings.length, before);

  // ── Pre-chat check: notion bound; platform search missing ──
  const check = await ia.checkMyInputs(db.client, T, 'alice', 'helper', '1');
  assert.strictEqual(check.status, 200);
  assert.deepStrictEqual(check.body.missing, [{ server: 'search', version: '1', input: 'key', label: 'key' }]);
  const checkBob = await ia.checkMyInputs(db.client, T, 'bob', 'helper', '1');
  assert.deepStrictEqual(checkBob.body.missing.map((m) => m.input), ['notion_token', 'key']);

  // Platform MCP binding is stored in the caller tenant.
  const putPlat = await ia.putMyInputs(db.client, T, 'bob', 'mcp', 'search', { bindings: { key: { user_secret_id: bobId } } });
  assert.strictEqual(putPlat.status, 200);
  assert.strictEqual(putPlat.body.source.catalog, 'platform');
  assert.ok(db.bindings.some((b) => b.tenant_id === T && b.source_name === 'search'));

  // ── Delete in use → 409, force unbinds ──
  const listed = await ia.listMySecrets(db.client, T, 'alice');
  assert.deepStrictEqual(listed.body.items[0].used_by, [{ kind: 'mcp', source_name: 'notion', input_name: 'notion_token' }]);
  const del = await ia.deleteMySecret(db.client, store, T, 'alice', sid, false);
  assert.strictEqual(del.status, 409);
  assert.strictEqual(del.body.error, 'secret_in_use');
  const delForce = await ia.deleteMySecret(db.client, store, T, 'alice', sid, true);
  assert.strictEqual(delForce.status, 200);
  assert.strictEqual(await store.meta(k8sName), null);
  assert.ok(!db.bindings.some((b) => b.user_secret_id === sid));

  // Audits carry ids only.
  assert.ok(db.audits.some((a) => a.action === 'secret.personal.create'));
  assert.ok(db.audits.some((a) => a.action === 'secret.personal.rotate'));
  assert.ok(db.audits.some((a) => a.action === 'input.binding.upsert' && a.resource_id === 'mcp/notion/notion_token'));
  assert.ok(!JSON.stringify(db.audits).includes('secret_'));

  // ── Admin shared secrets ──
  await store.upsert({ name: 'notion-admin', data: { token: 't' }, labels: ia.sharedLabels(T) });
  await store.upsert({ name: 'other-tenant', data: { token: 't' }, labels: ia.sharedLabels(OTHER) });
  assert.strictEqual((await ia.listSharedSecrets(store, T)).body.items.length, 1);
  assert.strictEqual(await ia.assertSharedWritable(store, T, 'notion-admin'), null);
  assert.strictEqual((await ia.assertSharedWritable(store, T, 'other-tenant')).status, 403);
  assert.strictEqual(await ia.verifySharedRefs(store, T, { notion_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' }), null);
  assert.strictEqual(
    (await ia.verifySharedRefs(store, T, { notion_token: 'k8s:secret/aura-mcp-secrets/other-tenant#token' })).status,
    403
  );
  assert.strictEqual(
    (await ia.verifySharedRefs(store, T, { notion_token: 'k8s:secret/aura-mcp-secrets/notion-admin#nope' })).body.error,
    'secret_ref_key_missing'
  );
  const bobKey = db.secrets.find((s) => s.principal_id === 'bob').k8s_name;
  assert.strictEqual(
    (await ia.verifySharedRefs(store, T, { notion_token: `k8s:secret/aura-mcp-secrets/${bobKey}#value` })).status,
    403,
    'personal secret cannot be an admin ref'
  );

  console.log('inputs-admin selftest OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
