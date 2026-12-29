'use strict';

const assert = require('assert');
const fixture = require('./testdata/resolve-overlay-items.cases.json');
const { overlayItemsFromRows, buildResolveResponse } = require('./resolve');
const { createPoolerLookup } = require('./pooler-lookup');

const TENANT = '11111111-1111-1111-1111-111111111111';
const OVERLAY_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const GROUP_ID = 'gggggggg-gggg-gggg-gggg-gggggggggggg';

for (const c of fixture.cases) {
  assert.deepStrictEqual(
    overlayItemsFromRows(c.rows, fixture.namespace),
    { cfg: c.expect_cfg, secret_refs: c.expect_secret_refs },
    c.name
  );
}

const inputs = [{ name: 'token', type: 'string', secret: true, user_editable: true }];
const source = {
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  tenant_id: TENANT,
  kind: 'mcp',
  name: 'notion',
  version: '1.0.0',
  entrypoint: 'main:factory',
  function: null,
  bundle_uri: 's3://b',
  checksum: 'sha256:x',
  sig_uri: 's3://sig',
  config: { api_base: 'https://api.notion.com', root_page: 'base' },
  runtime: 'nodejs',
  status: 'active',
  inputs,
  secret_refs: { token: 'k8s:secret/aura-mcp-secrets/notion-admin#token' },
  created_at: '2026-12-16T00:00:00.000Z',
};

(async () => {
  // 1) No overlay_id -> skips user_meta & user_meta_items, returns base bundle only.
  const baseCalls = [];
  const baseLookup = createPoolerLookup({
    async query(text, params) {
      baseCalls.push([text, params]);
      if (/FROM source_meta/.test(text)) return { rows: [source] };
      return { rows: [] };
    },
  });
  const baseRows = await baseLookup({
    tenant_id: TENANT,
    kind: 'mcp',
    name: 'notion',
    version: '1.0.0',
    principal: { id: 'user-1', tenant_id: TENANT },
  });
  assert.ok(!baseCalls.some(([t]) => /FROM user_meta/.test(t)), 'no user_meta query without overlay_id');
  const baseDone = buildResolveResponse(baseRows);
  assert.strictEqual(baseDone.type, 'control.resolve.done');
  assert.strictEqual(baseDone.user, null);
  assert.strictEqual(baseDone.cfg.root_page, 'base');
  assert.strictEqual(baseDone.secret_refs.token, 'k8s:secret/aura-mcp-secrets/notion-admin#token');
  assert.strictEqual(baseDone.bindings, undefined);
  assert.strictEqual(baseDone.source.ephemeral, false);
  assert.ok(baseCalls.some(([t]) => /FROM source_meta/.test(t) && /ephemeral/.test(t)), 'resolve SELECT includes ephemeral');

  // 2) overlay_id specified (private, owner == caller) -> merges user_meta_items.
  const ovCalls = [];
  const ovLookup = createPoolerLookup({
    async query(text, params) {
      ovCalls.push([text, params]);
      if (/FROM source_meta/.test(text)) return { rows: [source] };
      if (/FROM user_meta\b/.test(text)) {
        return {
          rows: [
            {
              id: OVERLAY_ID,
              tenant_id: TENANT,
              source_meta_id: source.id,
              principal_id: 'user-1',
              visibility: 'private',
              owner_principal: 'user-1',
              group_id: null,
              updated_at: '2026-12-21T00:00:00.000Z',
            },
          ],
        };
      }
      if (/FROM user_meta_items/.test(text)) {
        return {
          rows: [
            { key: 'root_page', value: 'my-page', user_secret_id: null, secret_ref: null, k8s_name: null },
            { key: 'token', value: null, user_secret_id: '44444444-4444-4444-4444-444444444444', secret_ref: null, k8s_name: 'aus-a' },
          ],
        };
      }
      return { rows: [] };
    },
  });
  const ovRows = await ovLookup({
    tenant_id: TENANT,
    kind: 'mcp',
    name: 'notion',
    version: '1.0.0',
    overlay_id: OVERLAY_ID,
    principal: { id: 'user-1', tenant_id: TENANT },
  });
  const ovDone = buildResolveResponse(ovRows);
  assert.strictEqual(ovDone.type, 'control.resolve.done');
  assert.strictEqual(ovDone.user.id, OVERLAY_ID);
  assert.strictEqual(ovDone.user.visibility, 'private');
  assert.strictEqual(ovDone.cfg.root_page, 'my-page');
  assert.strictEqual(ovDone.cfg.api_base, 'https://api.notion.com');
  assert.strictEqual(ovDone.secret_refs.token, 'k8s:secret/aura-mcp-secrets/aus-a#value');
  assert.strictEqual(ovDone.secrets, undefined);

  // 3) Private overlay called by non-owner -> acl_denied.
  const deniedRows = await ovLookup({
    tenant_id: TENANT,
    kind: 'mcp',
    name: 'notion',
    version: '1.0.0',
    overlay_id: OVERLAY_ID,
    principal: { id: 'intruder', tenant_id: TENANT },
  });
  const deniedDone = buildResolveResponse(deniedRows);
  assert.strictEqual(deniedDone.type, 'control.resolve.error');
  assert.strictEqual(deniedDone.error, 'acl_denied');

  // 4) Group overlay allows group member, denies non-member.
  const groupLookup = createPoolerLookup({
    async query(text, params) {
      if (/FROM source_meta/.test(text)) return { rows: [source] };
      if (/FROM user_meta\b/.test(text)) {
        return {
          rows: [
            {
              id: OVERLAY_ID,
              tenant_id: TENANT,
              source_meta_id: source.id,
              principal_id: 'team-fin',
              visibility: 'group',
              owner_principal: 'admin',
              group_id: GROUP_ID,
              updated_at: '2026-12-21T00:00:00.000Z',
            },
          ],
        };
      }
      if (/FROM control_group_members/.test(text)) {
        return params[0] === 'member-1' ? { rows: [{ group_id: GROUP_ID }] } : { rows: [] };
      }
      if (/FROM user_meta_items/.test(text)) {
        return { rows: [{ key: 'root_page', value: 'fin-page', user_secret_id: null, secret_ref: null, k8s_name: null }] };
      }
      return { rows: [] };
    },
  });
  const okGroup = buildResolveResponse(
    await groupLookup({
      tenant_id: TENANT,
      kind: 'mcp',
      name: 'notion',
      version: '1.0.0',
      overlay_id: OVERLAY_ID,
      principal: { id: 'member-1', tenant_id: TENANT },
    })
  );
  assert.strictEqual(okGroup.type, 'control.resolve.done');
  assert.strictEqual(okGroup.cfg.root_page, 'fin-page');

  const badGroup = buildResolveResponse(
    await groupLookup({
      tenant_id: TENANT,
      kind: 'mcp',
      name: 'notion',
      version: '1.0.0',
      overlay_id: OVERLAY_ID,
      principal: { id: 'outsider', tenant_id: TENANT },
    })
  );
  assert.strictEqual(badGroup.type, 'control.resolve.error');
  assert.strictEqual(badGroup.error, 'acl_denied');

  // 5) Missing overlay_id -> overlay_not_found.
  const missOverlay = buildResolveResponse(
    await baseLookup({
      tenant_id: TENANT,
      kind: 'mcp',
      name: 'notion',
      version: '1.0.0',
      overlay_id: OVERLAY_ID,
      principal: { id: 'user-1', tenant_id: TENANT },
    })
  );
  assert.strictEqual(missOverlay.type, 'control.resolve.error');
  assert.strictEqual(missOverlay.error, 'overlay_not_found');

  console.log('resolve-bindings (overlay items + visibility) selftest OK');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
