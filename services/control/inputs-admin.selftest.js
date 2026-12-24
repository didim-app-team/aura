'use strict';

const assert = require('assert');
const crypto = require('crypto');
const { createMemorySecretsStore } = require('./secrets-store');
const ia = require('./inputs-admin');

const T = '11111111-1111-4111-8111-111111111111';
const PLAT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
process.env.AURA_PLATFORM_TENANT_ID = PLAT;
delete process.env.AURA_ACL_ENFORCE;

function fakeDb() {
  const db = { sources: [], secrets: [], overlays: [], overlayItems: [], audits: [], acl: [] };
  let guc = null;
  db.client = {
    async query(text, p = []) {
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
      if (/set_config\('app\.tenant_id'/.test(text)) {
        guc = p[0];
        return { rows: [] };
      }
      const tenantGuard = () => assert.strictEqual(guc, p[0], `GUC ${guc} vs ${p[0]}: ${text}`);
      if (/FROM source_meta/.test(text) && /AND id = \$2/.test(text)) {
        tenantGuard();
        return { rows: db.sources.filter((s) => s.tenant_id === p[0] && s.id === p[1] && s.status === 'active') };
      }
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
        db.audits.push({ actor: p[1], action: p[2], resource_type: p[3], resource_id: p[4] });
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
      if (/^\s*SELECT[\s\S]*FROM control_user_secrets/.test(text) && /AND id = \$3/.test(text)) {
        tenantGuard();
        return { rows: db.secrets.filter((s) => s.tenant_id === p[0] && s.principal_id === p[1] && s.id === p[2]) };
      }
      if (/^\s*SELECT[\s\S]*FROM control_user_secrets/.test(text)) {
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
      if (/INSERT INTO user_meta\b/.test(text)) {
        tenantGuard();
        let ov = db.overlays.find((o) => o.source_meta_id === p[1] && o.principal_id === p[2]);
        if (!ov) {
          ov = {
            id: crypto.randomUUID(),
            tenant_id: p[0],
            source_meta_id: p[1],
            principal_id: p[2],
            visibility: p[3] || 'private',
            owner_principal: p[4] || p[2],
            group_id: null,
            updated_at: 'now',
          };
          db.overlays.push(ov);
        }
        return { rows: [ov] };
      }
      if (/FROM user_meta\b/.test(text) && /\bid = \$2::uuid/.test(text)) {
        tenantGuard();
        return {
          rows: db.overlays.filter(
            (o) => o.tenant_id === p[0] && o.id === p[1] && o.source_meta_id === p[2]
          ),
        };
      }
      if (/FROM user_meta\b/.test(text)) {
        tenantGuard();
        return {
          rows: db.overlays.filter(
            (o) => o.tenant_id === p[0] && o.source_meta_id === p[1] && o.principal_id === p[2]
          ),
        };
      }
      if (/DELETE FROM user_meta_items/.test(text) && /user_secret_id = \$2/.test(text)) {
        tenantGuard();
        db.overlayItems = db.overlayItems.filter((i) => !(i.tenant_id === p[0] && i.user_secret_id === p[1]));
        return { rows: [] };
      }
      if (/DELETE FROM user_meta_items/.test(text)) {
        tenantGuard();
        db.overlayItems = db.overlayItems.filter(
          (i) => !(i.tenant_id === p[0] && i.overlay_id === p[1] && i.key === p[2])
        );
        return { rows: [] };
      }
      if (/INSERT INTO user_meta_items/.test(text)) {
        tenantGuard();
        db.overlayItems = db.overlayItems.filter(
          (i) => !(i.overlay_id === p[1] && i.key === p[2])
        );
        db.overlayItems.push({
          tenant_id: p[0],
          overlay_id: p[1],
          key: p[2],
          value: p[3],
          user_secret_id: p[4],
          secret_ref: p[5] || null,
        });
        return { rows: [] };
      }
      if (/FROM user_meta_items i\s+JOIN user_meta u/.test(text) && /i\.user_secret_id = \$2/.test(text)) {
        tenantGuard();
        const rows = db.overlayItems
          .filter((i) => i.tenant_id === p[0] && i.user_secret_id === p[1])
          .map((i) => {
            const u = db.overlays.find((o) => o.id === i.overlay_id);
            return {
              user_secret_id: i.user_secret_id,
              overlay_id: i.overlay_id,
              source_meta_id: u ? u.source_meta_id : null,
              ...(() => {
                const m = db.sources.find((x) => u && x.id === u.source_meta_id);
                return { kind: m ? m.kind : null, source_name: m ? m.name : null };
              })(),
              principal_id: u ? u.principal_id : null,
              key: i.key,
            };
          });
        return { rows };
      }
      if (/FROM user_meta_items i\s+JOIN user_meta u/.test(text)) {
        tenantGuard();
        const mySecretIds = new Set(
          db.secrets.filter((s) => s.tenant_id === p[0] && s.principal_id === p[1]).map((s) => s.id)
        );
        const rows = db.overlayItems
          .filter((i) => i.tenant_id === p[0] && i.user_secret_id && mySecretIds.has(i.user_secret_id))
          .map((i) => {
            const u = db.overlays.find((o) => o.id === i.overlay_id);
            return {
              user_secret_id: i.user_secret_id,
              overlay_id: i.overlay_id,
              source_meta_id: u ? u.source_meta_id : null,
              ...(() => {
                const m = db.sources.find((x) => u && x.id === u.source_meta_id);
                return { kind: m ? m.kind : null, source_name: m ? m.name : null };
              })(),
              principal_id: u ? u.principal_id : null,
              key: i.key,
            };
          });
        return { rows };
      }
      if (/FROM user_meta_items/.test(text)) {
        tenantGuard();
        return {
          rows: db.overlayItems.filter((i) => i.tenant_id === p[0] && i.overlay_id === p[1]),
        };
      }
      throw new Error(`unexpected: ${text}`);
    },
  };
  return db;
}

const NOTION1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOTION2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SEARCH1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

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
    id: NOTION1, tenant_id: T, kind: 'mcp', name: 'notion', version: '1', status: 'active', created_at: '1',
    config: { api_base: 'https://api.notion.com', region: 'us' }, inputs: NOTION_INPUTS, secret_refs: null,
  });
  // Platform global MCP with personal input (no own-tenant copy).
  db.sources.push({
    id: SEARCH1, tenant_id: PLAT, kind: 'mcp', name: 'search', version: '1', status: 'active', created_at: '1',
    config: {}, inputs: [{ name: 'key', type: 'string', secret: true, required: true, user_editable: true }], secret_refs: null,
  });
  db.acl.push({ source_meta_id: SEARCH1, resource_kind: 'mcp', visibility: 'global' });

  // ── Personal secrets ──
  const created = await ia.createMySecret(db.client, store, T, 'alice', { name: '내 Notion 토큰', value: 'secret_alice' });
  assert.strictEqual(created.status, 201);
  const sid = created.body.secret.id;
  assert.ok(!JSON.stringify(created.body).includes('secret_alice'));
  const k8sName = db.secrets[0].k8s_name;
  assert.match(k8sName, /^aus-[0-9a-f]{24}$/);
  assert.deepStrictEqual(store._peek(k8sName), { value: 'secret_alice' });

  const bob = await ia.createMySecret(db.client, store, T, 'bob', { name: 'bob key', value: 'secret_bob' });
  const bobId = bob.body.secret.id;

  assert.strictEqual((await ia.updateMySecret(db.client, store, T, 'alice', sid, { value: 'secret_alice2' })).status, 200);
  assert.strictEqual((await ia.updateMySecret(db.client, store, T, 'bob', sid, { value: 'hijack' })).status, 404);

  // ── Overlay items via /v1/me/inputs/{source_id} (no control_input_bindings) ──
  const view0 = await ia.getMyInputs(db.client, T, 'alice', NOTION1);
  assert.strictEqual(view0.status, 200);
  assert.strictEqual(view0.body.overlay_id, null);
  assert.deepStrictEqual(view0.body.items.map((i) => i.name), ['notion_token', 'root_page_id', 'region']);

  const put = await ia.putMyInputs(db.client, T, 'alice', NOTION1, {
    items: { notion_token: { user_secret_id: sid }, root_page_id: { value: 'p-1' } },
  });
  assert.strictEqual(put.status, 200);
  assert.ok(put.body.overlay_id, 'putMyInputs creates/returns overlay_id');
  const aliceNotionOverlayId = put.body.overlay_id;
  assert.deepStrictEqual(put.body.items[0].binding, { user_secret_id: sid });
  assert.deepStrictEqual(put.body.items[1].binding, { value: 'p-1' });

  // Agent referencing notion WITH alice's overlay_id and search WITHOUT overlay_id:
  db.sources.push({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', tenant_id: T, kind: 'agent', name: 'helper', version: '1', status: 'active', created_at: '1',
    config: {
      tools: [
        { server: 'notion', version: '1', overlay_id: aliceNotionOverlayId },
        { server: 'search', version: '1' },
      ],
    },
    inputs: null, secret_refs: null,
  });

  // Locked item / unknown / bad value / someone else's secret.
  assert.strictEqual(
    (await ia.putMyInputs(db.client, T, 'alice', NOTION1, { items: { api_base: { value: 'https://evil' } } })).body.error,
    'input_not_editable'
  );
  assert.strictEqual(
    (await ia.putMyInputs(db.client, T, 'alice', NOTION1, { items: { nope: { value: 'x' } } })).body.error,
    'input_unknown'
  );
  assert.strictEqual(
    (await ia.putMyInputs(db.client, T, 'alice', NOTION1, { items: { region: { value: 'kr' } } })).body.error,
    'input_value_invalid'
  );
  const before = db.overlayItems.length;
  const stolen = await ia.putMyInputs(db.client, T, 'alice', NOTION1, {
    items: { root_page_id: { value: 'p-2' }, notion_token: { user_secret_id: bobId } },
  });
  assert.strictEqual(stolen.status, 403);
  assert.strictEqual(stolen.body.error, 'secret_forbidden');
  assert.strictEqual(db.overlayItems.length, before);

  // ── Pre-chat check: notion satisfied via overlay_id; search has no overlay_id -> bundle missing `key` ──
  const check = await ia.checkMyInputs(db.client, T, 'alice', 'helper', '1');
  assert.strictEqual(check.status, 200);
  assert.deepStrictEqual(check.body.missing, [{ server: 'search', version: '1', source_id: SEARCH1, input: 'key', label: 'key' }]);

  // Platform MCP overlay is stored in caller tenant.
  const putPlat = await ia.putMyInputs(db.client, T, 'bob', SEARCH1, { items: { key: { user_secret_id: bobId } } });
  assert.strictEqual(putPlat.status, 200);
  assert.strictEqual(putPlat.body.source.catalog, 'platform');
  assert.ok(db.overlays.some((o) => o.tenant_id === T && o.source_meta_id === SEARCH1));

  // ── Overlays are per version id: notion v2 starts empty ──
  db.sources.push({
    id: NOTION2, tenant_id: T, kind: 'mcp', name: 'notion', version: '2', status: 'active', created_at: '2',
    config: {}, inputs: [{ name: 'notion_token', type: 'string', required: true, user_editable: true }], secret_refs: null,
  });
  const v2 = await ia.getMyInputs(db.client, T, 'alice', NOTION2);
  assert.strictEqual(v2.status, 200);
  assert.strictEqual(v2.body.overlay_id, null);

  // ── Delete in use → 409, force unbinds from user_meta_items ──
  const listed = await ia.listMySecrets(db.client, T, 'alice');
  assert.strictEqual(listed.body.items[0].used_by.length, 1);
  assert.strictEqual(listed.body.items[0].used_by[0].overlay_id, aliceNotionOverlayId);
  assert.strictEqual(listed.body.items[0].used_by[0].key, 'notion_token');
  assert.strictEqual(listed.body.items[0].used_by[0].source_name, 'notion');
  assert.strictEqual(listed.body.items[0].used_by[0].kind, 'mcp');
  const del = await ia.deleteMySecret(db.client, store, T, 'alice', sid, false);
  assert.strictEqual(del.status, 409);
  assert.strictEqual(del.body.error, 'secret_in_use');
  const delForce = await ia.deleteMySecret(db.client, store, T, 'alice', sid, true);
  assert.strictEqual(delForce.status, 200);
  assert.strictEqual(await store.meta(k8sName), null);
  assert.ok(!db.overlayItems.some((i) => i.user_secret_id === sid));

  // ── A value in K8s always has its row, wherever create/delete stops ──
  {
    const d = fakeDb();
    const s = createMemorySecretsStore({}, { namespace: 'aura-mcp-secrets' });
    const down = () => Promise.reject(new Error('k8s down'));
    const make = (st, name) => ia.createMySecret(d.client, st, T, 'carol', { name, value: 'v-carol' });

    // The row is committed before the value is written.
    let rowsAtWrite = -1;
    let labels = null;
    const ok = await make({ ...s, upsert: (b) => { rowsAtWrite = d.secrets.length; labels = b.labels; return s.upsert(b); } }, 'k1');
    assert.strictEqual(ok.status, 201);
    assert.strictEqual(rowsAtWrite, 1);
    const id1 = ok.body.secret.id;
    const name1 = d.secrets[0].k8s_name;

    // A taken name never touches the store.
    const dup = await make({ ...s, upsert: () => assert.fail('must not write') }, 'k1');
    assert.strictEqual(dup.status, 409);
    assert.strictEqual(dup.body.error, 'secret_name_taken');

    // Write failed: nothing is left, even if K8s had stored the value before the error.
    await assert.rejects(make({ ...s, upsert: async (b) => { await s.upsert(b); throw new Error('timeout'); } }, 'k2'), /timeout/);
    assert.strictEqual(d.secrets.length, 1);
    assert.strictEqual((await s.list()).length, 1);

    // Cleanup failed too (same state as a crash): the row stays, so the owner can fill or delete it.
    const before = d.audits.length;
    await assert.rejects(make({ ...s, upsert: down, remove: down }, 'k3'), /k8s down/);
    const left = d.secrets.find((x) => x.name === 'k3');
    assert.ok(left);
    assert.strictEqual(d.audits.length, before, 'a failed create is not audited as created');
    assert.strictEqual((await ia.updateMySecret(d.client, s, T, 'carol', left.id, { value: 'v2' })).status, 200);
    assert.deepStrictEqual((await s.meta(left.k8s_name)).labels, labels, 'refilled value carries the owner labels');
    assert.strictEqual((await ia.deleteMySecret(d.client, s, T, 'carol', left.id, false)).status, 200);

    // Row erased between the two steps: no value is written for it.
    const real = d.client.query;
    d.client.query = async (text, p) => {
      if (/FOR UPDATE/.test(text)) d.secrets = d.secrets.filter((x) => x.name !== 'k4');
      return real(text, p);
    };
    assert.strictEqual((await make({ ...s, upsert: () => assert.fail('must not write') }, 'k4')).status, 404);
    d.client.query = real;

    // Delete: the value goes first; if that fails the row stays and delete can be repeated.
    await assert.rejects(ia.deleteMySecret(d.client, { ...s, remove: down }, T, 'carol', id1, false), /k8s down/);
    assert.ok(d.secrets.some((x) => x.id === id1));
    assert.strictEqual((await ia.deleteMySecret(d.client, s, T, 'carol', id1, false)).status, 200);
    assert.strictEqual(await s.meta(name1), null);
    assert.strictEqual(d.secrets.length, 0);
  }

  // Audits carry ids only, using overlay.item.upsert.
  assert.ok(db.audits.some((a) => a.action === 'secret.personal.create'));
  assert.ok(db.audits.some((a) => a.action === 'overlay.item.upsert'));
  assert.ok(!JSON.stringify(db.audits).includes('secret_alice'));

  // ── Admin shared secrets ──
  await store.upsert({ name: 'notion-admin', data: { token: 't' }, labels: ia.sharedLabels(T) });
  await store.upsert({ name: 'other-tenant', data: { token: 't' }, labels: ia.sharedLabels(OTHER) });
  assert.strictEqual((await ia.listSharedSecrets(store, T)).body.items.length, 1);
  assert.strictEqual(await ia.assertSharedWritable(store, T, 'notion-admin'), null);
  assert.strictEqual((await ia.assertSharedWritable(store, T, 'other-tenant')).status, 403);
  assert.strictEqual(await ia.verifySharedRefs(store, T, { notion_token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' }), null);

  console.log('inputs-admin selftest OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
