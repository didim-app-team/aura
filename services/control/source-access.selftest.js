'use strict';

/**
 * Who may register, read and change a source, over real HTTP with real tokens: operator, owner, another
 * user. Runs against an in-memory stand-in; with AURA_TEST_PG_URL set also against that PostgreSQL
 * (a throwaway one: deploy/scripts/smoke-source-access.sh).
 */

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { createAdminServer } = require('./admin-server');
const { buildAuthenticate } = require('./admin-entrypoint');
const { mintHmacTokenForTest } = require('./principal-hmac');
const { withTenantTx } = require('./tenant-tx');

const T = '33333333-3333-4333-8333-333333333333';
const GROUP = '44444444-4444-4444-8444-444444444444';
const OPS = 'ops-token-of-this-test';
const HMAC = 'hmac-secret-of-this-test';
const PROMPT = 'prompt text of the owner';

/** The statements these requests use, on plain arrays. */
function memoryDb() {
  const sources = [];
  const acl = [];
  const overlays = [];
  const items = [];
  const favorites = [];
  const byId = (p) => sources.filter((s) => s.tenant_id === p[0] && s.id === p[1]);
  return {
    async query(text, p = []) {
      const q = text.replace(/\s+/g, ' ');
      const rows = (r) => ({ rows: r });
      if (/^ ?INSERT INTO source_meta/.test(q)) {
        const row = {
          id: p[0], tenant_id: p[1], kind: p[2], name: p[3], version: p[4], entrypoint: p[5], function: p[6], bundle_uri: p[7],
          checksum: p[8], sig_uri: p[9], config: JSON.parse(p[10]), runtime: p[11], status: 'pending', ephemeral: p[12],
          inputs: null, secret_refs: null, egress_hosts: null, created_at: new Date(),
        };
        sources.push(row);
        return rows([{ ...row }]);
      }
      if (/UPDATE source_meta SET config/.test(q)) byId(p).forEach((s) => (s.config = JSON.parse(p[2])));
      else if (/UPDATE source_meta SET ephemeral = false/.test(q)) byId(p).forEach((s) => (s.ephemeral = false));
      else if (/UPDATE source_meta SET status = '(\w+)'/.test(q)) {
        const to = /SET status = '(\w+)'/.exec(q)[1];
        const from = /AND status = '(\w+)'/.exec(q)[1];
        const hit = byId(p).filter((s) => s.status === from);
        hit.forEach((s) => (s.status = to));
        return rows(hit.map((s) => ({ id: s.id, status: s.status })));
      } else if (/DELETE FROM control_source_acl/.test(q)) {
        for (let i = acl.length - 1; i >= 0; i -= 1) if (acl[i].source_meta_id === p[1]) acl.splice(i, 1);
      } else if (/INSERT INTO control_source_acl .* SELECT/.test(q)) {
        acl.filter((a) => a.source_meta_id === p[1]).forEach((a) => acl.push({ ...a, source_meta_id: p[2] }));
      } else if (/INSERT INTO control_favorites .* SELECT/.test(q)) {
        favorites.filter((f) => f.source_meta_id === p[1]).forEach((f) => favorites.push({ ...f, source_meta_id: p[2] }));
      } else if (/INSERT INTO control_favorites/.test(q)) {
        favorites.push({ principal_id: p[1], source_meta_id: p[2] });
        return rows([{ source_meta_id: p[2] }]);
      } else if (/FROM control_favorites/.test(q)) return rows(favorites.filter((f) => f.principal_id === p[1]));
      else if (/INSERT INTO control_source_acl/.test(q)) {
        const mcp = /'mcp'/.test(q);
        acl.push({
          source_meta_id: p[1], resource_kind: mcp ? 'mcp' : 'agent', visibility: p[2],
          owner_principal: mcp ? null : p[3], group_id: mcp ? null : p[4], principal_id: null,
        });
      } else if (/FROM control_source_acl/.test(q)) {
        const ids = [].concat(/ANY\(\$1/.test(q) ? p[0] : p[1]);
        return rows(acl.filter((a) => ids.includes(a.source_meta_id) && (!/resource_kind = 'agent'/.test(q) || a.resource_kind === 'agent')));
      } else if (/FROM control_group_members/.test(q)) return rows(p[0] === 'member' ? [{ group_id: GROUP }] : []);
      else if (/INSERT INTO user_meta_items/.test(q)) items.push({ overlay_id: p[1], key: p[2], value: JSON.parse(p[3]) });
      else if (/INSERT INTO user_meta /.test(q)) {
        const o = { id: crypto.randomUUID(), source_meta_id: p[1], principal_id: p[2], visibility: p[3], owner_principal: p[2] };
        overlays.push(o);
        return rows([o]);
      } else if (/FROM user_meta_items/.test(q)) return rows(items.filter((i) => [].concat(p[1]).includes(i.overlay_id)));
      else if (/FROM user_meta /.test(q)) return rows(overlays.filter((o) => o.source_meta_id === p[1]));
      else if (/FROM source_meta/.test(q)) {
        if (/id = \$2::uuid/.test(q)) return rows(byId(p).map((s) => ({ ...s })));
        if (/name = \$3/.test(q)) {
          return rows(sources.filter((s) => s.tenant_id === p[0] && s.kind === p[1] && s.name === p[2] && (!/version = \$4/.test(q) || s.version === p[3])));
        }
        return rows(sources.filter((s) => s.tenant_id === p[0] && (!/status = 'active'/.test(q) || (s.status === 'active' && !s.ephemeral))));
      }
      return rows([]);
    },
  };
}

async function scenario(client) {
  const files = new Map();
  Object.assign(process.env, { AURA_ADMIN_BEARER: OPS, AURA_HMAC_SECRET: HMAC, AURA_ACL_ENFORCE: '1' });
  const server = createAdminServer({
    client,
    authenticate: buildAuthenticate(),
    objectStore: {
      getObject: async (uri) => files.get(uri) || null,
      presignPut: async ({ bundle_uri }) => ({ upload_url: 'http://s3.test/x', bundle_uri, headers: {} }),
    },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const token = (who) => (who === 'ops' ? OPS : mintHmacTokenForTest(HMAC, T, who, Math.floor(Date.now() / 1000) + 600));
  const call = (who, method, path, body, extra = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: server.address().port, method, path, headers: { authorization: `Bearer ${token(who)}`, 'x-aura-tenant-id': T, 'content-type': 'application/json', ...extra } },
        (res) => {
          let text = '';
          res.on('data', (d) => (text += d));
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}'), text }));
        }
      );
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const run = `t${Date.now().toString(36)}`;
  let n = 0;
  const agent = (config = {}, extra = {}) => ({
    kind: 'agent', name: `${run}-${(n += 1)}`, version: '1', entrypoint: 'aura:createAgent', runtime: 'nodejs', ephemeral: true,
    config: { system_prompt: PROMPT, ...config }, ...extra,
  });
  const made = async (who, body) => {
    const r = await call(who, 'POST', '/v1/sources', body);
    assert.strictEqual(r.status, 201, r.text);
    return r.body.source;
  };
  const expect = async (status, ...args) => {
    const r = await call(...args);
    assert.strictEqual(r.status, status, `${args.slice(0, 3).join(' ')} → ${r.status} ${r.text}`);
    return r;
  };

  try {
    // The owner's whole path in Chat: create, test the draft, publish, share, take down.
    const mine = await made('owner', agent());
    const at = `/v1/sources/${mine.id}`;
    assert.strictEqual(mine.config.owner_principal_id, 'owner');
    assert.strictEqual(mine.sig_uri, null);
    for (const step of ['activate', 'publish', 'retire']) await expect(403, 'other', 'POST', `${at}/${step}`, { reason: 'x' });
    await expect(200, 'owner', 'POST', `${at}/activate`);
    assert.strictEqual((await expect(200, 'owner', 'GET', at)).body.source.config.system_prompt, PROMPT);
    await expect(403, 'other', 'POST', `${at}/publish`);
    await expect(200, 'owner', 'POST', `${at}/publish`);
    const hidden = await expect(404, 'other', 'GET', at);
    assert.ok(!hidden.text.includes(PROMPT));
    await expect(404, 'other', 'GET', `${at}/overlays`);
    await expect(403, 'other', 'PUT', `${at}/visibility`, { visibility: 'tenant' });

    // Reading follows the visibility; changing stays with the owner.
    await expect(200, 'owner', 'PUT', `${at}/visibility`, { visibility: 'tenant' });
    await expect(200, 'other', 'GET', at);
    await expect(403, 'other', 'POST', `${at}/retire`, { reason: 'x' });
    await expect(200, 'owner', 'PUT', `${at}/visibility`, { visibility: 'group', group_id: GROUP });
    await expect(200, 'member', 'GET', at);
    await expect(200, 'owner', 'GET', at);
    await expect(404, 'other', 'GET', at);

    // Everyone sees only their own settings; an operator sees all.
    await expect(200, 'owner', 'PUT', `${at}/visibility`, { visibility: 'tenant' });
    for (const who of ['owner', 'other']) {
      await expect(200, 'ops', 'PUT', `${at}/overlays/${who}`, { visibility: 'tenant', config: { note: `value of ${who}` } });
    }
    const own = await expect(200, 'other', 'GET', `${at}/overlays`);
    assert.deepStrictEqual(own.body.overlays.map((o) => o.principal_id), ['other']);
    assert.ok(!own.text.includes('value of owner'));
    assert.strictEqual((await expect(200, 'ops', 'GET', `${at}/overlays`)).body.overlays.length, 2);
    const inherit = (from, version, extra = {}) => ({
      kind: 'agent', name: from.name, version, entrypoint: 'aura:createAgent', runtime: 'nodejs',
      inherit_from: from.id, config: { icon: 'chart', system_prompt: 'changed', visibility: 'tenant' }, ...extra,
    });
    // An overlay belongs to one version and cannot move along.
    assert.strictEqual((await expect(409, 'owner', 'POST', '/v1/sources', inherit(mine, '2'))).body.error, 'inherit_unsupported');
    await expect(200, 'owner', 'POST', `${at}/retire`, { reason: 'done' });

    // Icon change after publishing: a new version with the same definition, group access and favorites.
    const v1 = await made('owner', agent({ icon: 'news', replaces: [mine.id] }, { ephemeral: false }));
    assert.ok(!('replaces' in v1.config));
    await expect(409, 'owner', 'POST', '/v1/sources', inherit(v1, '2'));
    await expect(200, 'owner', 'POST', `/v1/sources/${v1.id}/activate`);
    await expect(200, 'owner', 'PUT', `/v1/sources/${v1.id}/visibility`, { visibility: 'group', group_id: GROUP });
    await expect(200, 'member', 'PUT', `/v1/favorites/${v1.id}`);
    await expect(409, 'member', 'POST', '/v1/sources', inherit(v1, '2'));
    await expect(404, 'member', 'POST', '/v1/sources', inherit(v1, '2', { name: `${run}-stolen` }));
    await expect(400, 'owner', 'POST', '/v1/sources', inherit(v1, '2', { inherit_from: 'nope' }));
    await expect(400, 'owner', 'POST', '/v1/sources', inherit(v1, '2', { ephemeral: true }));
    await expect(400, 'owner', 'POST', '/v1/sources', inherit(v1, '2', { config: { icon: 'https://x.test/a.svg' } }));
    await expect(400, 'ops', 'POST', '/v1/sources', inherit(v1, '2'));
    const v2 = await made('owner', inherit(v1, '2'));
    assert.deepStrictEqual(v2.config, { system_prompt: PROMPT, owner_principal_id: 'owner', visibility: 'group', icon: 'chart', replaces: [v1.id] });
    assert.strictEqual(v2.ephemeral, false);
    assert.strictEqual((await expect(200, 'owner', 'GET', `/v1/sources/${v1.id}`)).body.source.config.icon, 'news');
    await expect(200, 'owner', 'POST', `/v1/sources/${v2.id}/activate`);
    const listed = (await expect(200, 'member', 'GET', '/v1/sources')).body.sources.find((s) => s.id === v2.id);
    assert.strictEqual(listed.icon, 'chart');
    assert.deepStrictEqual(listed.replaces, [v1.id]);
    assert.strictEqual(listed.config, undefined);
    await expect(404, 'other', 'GET', `/v1/sources/${v2.id}`);
    assert.ok((await expect(200, 'member', 'GET', '/v1/favorites')).body.favorites.some((f) => f.source_meta_id === v2.id));
    assert.strictEqual((await expect(409, 'owner', 'POST', '/v1/sources', inherit(v1, '3'))).body.error, 'inherit_superseded');
    const v3 = await made('owner', inherit(v2, '3'));
    assert.deepStrictEqual(v3.config.replaces, [v1.id, v2.id]);

    // The owner is the caller, whatever the request says.
    for (const config of [{ owner_principal_id: 'other' }, { ownerPrincipalId: 'other' }, { owner: 'other' }]) {
      await expect(403, 'owner', 'POST', '/v1/sources', agent(config));
    }
    await made('owner', agent({ owner_principal_id: 'owner' }));
    await expect(400, 'owner', 'POST', '/v1/sources', agent({ visibility: 'global' }));
    assert.strictEqual(
      (await call('owner', 'POST', '/v1/sources', agent(), { 'x-aura-principal-id': 'other' })).body.source.config.owner_principal_id,
      'owner'
    );
    assert.strictEqual((await made('ops', agent({ owner_principal_id: 'other' }))).config.owner_principal_id, 'other');

    // No owner: only an operator changes it.
    const none = await made('ops', agent({ visibility: 'tenant' }));
    const noneAt = `/v1/sources/${none.id}`;
    assert.ok(!none.config.owner_principal_id);
    await expect(403, 'other', 'POST', `${noneAt}/activate`);
    await expect(200, 'ops', 'POST', `${noneAt}/activate`);
    await expect(200, 'other', 'GET', noneAt);
    await expect(403, 'other', 'POST', `${noneAt}/publish`);
    await expect(403, 'other', 'PUT', `${noneAt}/visibility`, { visibility: 'private' });
    await expect(403, 'other', 'POST', `${noneAt}/retire`, { reason: 'x' });
    await expect(200, 'ops', 'POST', `${noneAt}/publish`);
    await expect(200, 'ops', 'POST', `${noneAt}/retire`, { reason: 'x' });

    // Users register built-in agents; everything that brings code or an endpoint is for operators.
    const code = Buffer.from('exports.factory = () => ({ listTools: async () => [], runTool: async () => ({}) });');
    const checksum = 'sha256:' + crypto.createHash('sha256').update(code).digest('hex');
    const upload = { kind: 'mcp', name: `${run}-tool`, version: '1' };
    await expect(403, 'owner', 'POST', '/v1/bundles/presign', upload);
    const { bundle_uri } = (await expect(200, 'ops', 'POST', '/v1/bundles/presign', upload)).body;
    files.set(bundle_uri, code);
    const zip = { ...upload, runtime: 'nodejs', entrypoint: 'main:factory', bundle_uri, checksum };
    for (const body of [
      zip,
      { ...zip, kind: 'agent' },
      { ...upload, runtime: 'custom', function: 'aura-mcp-invoke-x' },
      { ...upload, entrypoint: 'aura:streamableHttp', config: { mcp_endpoint: 'https://example.com/mcp' } },
      { ...upload, kind: 'agent', entrypoint: 'aura:a2a', config: { a2a_endpoint: 'https://example.com' } },
    ]) {
      assert.strictEqual((await expect(403, 'owner', 'POST', '/v1/sources', body)).body.error, 'registration_admin_only');
    }

    // A code bundle carries the mark the runtime asks for, also when the form sends none.
    const tool = await made('ops', zip);
    assert.strictEqual(tool.sig_uri, 'unsigned:admin-registered');
    const { buildFactory } = require('../mcp-invoke/nodejs/factory');
    const opened = await buildFactory({}, { source: tool, loadBundle: async (s) => files.get(s.bundle_uri) });
    assert.deepStrictEqual(await opened.listTools(), []);
    const toolAt = `/v1/sources/${tool.id}`;
    await expect(404, 'other', 'GET', toolAt);
    await expect(403, 'other', 'POST', `${toolAt}/activate`);
    await expect(200, 'ops', 'POST', `${toolAt}/activate`);
    await expect(200, 'ops', 'PUT', `${toolAt}/acl`, { grants: [{ visibility: 'tenant' }] });
    await expect(200, 'other', 'GET', toolAt);
    await expect(403, 'other', 'POST', `${toolAt}/retire`, { reason: 'x' });

    // Code registered for a user by an operator is still activated by an operator.
    const agentCode = { ...upload, kind: 'agent', name: `${run}-coded` };
    const agentUri = (await expect(200, 'ops', 'POST', '/v1/bundles/presign', agentCode)).body.bundle_uri;
    files.set(agentUri, code);
    const coded = await made('ops', { ...zip, ...agentCode, bundle_uri: agentUri, config: { owner_principal_id: 'owner' } });
    await expect(403, 'owner', 'POST', `/v1/sources/${coded.id}/activate`);
    await expect(200, 'ops', 'POST', `/v1/sources/${coded.id}/activate`);

    for (const who of ['ops', 'owner']) {
      await expect(404, who, 'GET', `/v1/sources/${crypto.randomUUID()}`);
      await expect(404, who, 'GET', '/v1/sources/not-an-id');
    }
  } finally {
    await new Promise((r) => server.close(r));
  }
}

async function live() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.AURA_TEST_PG_URL, max: 10 });
  await withTenantTx(pool, T, async (c) => {
    await c.query("INSERT INTO control_principals (tenant_id, principal_id, display_name) VALUES ($1, 'member', 'member')", [T]);
    await c.query("INSERT INTO control_groups (id, tenant_id, name) VALUES ($1, $2, 'group')", [GROUP, T]);
    await c.query("INSERT INTO control_group_members (tenant_id, group_id, principal_id) VALUES ($1, $2, 'member')", [T, GROUP]);
  });
  await scenario(pool);
  await pool.end();
}

(async () => {
  await scenario(memoryDb());
  const real = Boolean(process.env.AURA_TEST_PG_URL);
  if (real) await live();
  console.log(`source-access.selftest: PASS${real ? ' (with PostgreSQL)' : ''}`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
