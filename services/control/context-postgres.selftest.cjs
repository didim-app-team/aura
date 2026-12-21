// Run only against a disposable PostgreSQL instance. Uses an isolated schema and role.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID: id } = require('node:crypto');
const { Client } = require('pg');
const { save, list } = require('./context-overlays');
const { withTenantTx } = require('./tenant-tx');
const { createPoolerLookup } = require('./pooler-lookup');
const { putMyInputs, deleteMySecret } = require('./inputs-admin');

async function run() {
  if (!process.env.AURA_TEST_PG) throw Error('set AURA_TEST_PG to a disposable test database');
  const clients = [0, 1, 2].map(() => new Client({ connectionString: process.env.AURA_TEST_PG }));
  const [root, c, d] = clients;
  const scope = 'test_' + id().replaceAll('-', '');
  const tenant = id(),
    platform = id(),
    a = id(),
    b = id(),
    m = id(),
    s1 = id(),
    s2 = id();
  process.env.AURA_CONTEXT_OVERLAY_TENANTS = tenant;
  process.env.AURA_PLATFORM_TENANT_ID = platform;
  process.env.AURA_ACL_ENFORCE = '0';
  await Promise.all(clients.map((x) => x.connect()));
  try {
    await root.query(`CREATE ROLE ${scope}; CREATE SCHEMA ${scope}; SET search_path=${scope}`);
    for (const file of [
      'control_meta',
      'control_acl',
      'control_user_secrets',
      'control_context_overlays',
      'control_context_overlays',
    ])
      await root.query(fs.readFileSync(__dirname + '/../../deploy/sql/' + file + '.sql', 'utf8'));
    await root.query(`GRANT USAGE ON SCHEMA ${scope} TO ${scope}; GRANT ALL ON ALL TABLES IN SCHEMA ${scope} TO ${scope};
      GRANT ALL ON ALL SEQUENCES IN SCHEMA ${scope} TO ${scope}`);
    for (const x of [c, d]) await x.query(`SET ROLE ${scope}; SET search_path=${scope}`);
    const inputs = [
      { name: 'token', secret: true, type: 'string', required: true, user_editable: true },
      { name: 'timeout', type: 'number', user_editable: false },
    ];
    for (const [key, kind, name] of [
      [a, 'agent', 'A'],
      [b, 'agent', 'B'],
      [m, 'mcp', 'Notion'],
    ])
      await root.query(
        `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,inputs,config,ephemeral)
        VALUES ($1,$2,$3,$4,'1','app:run','test','test',$5,'{"owner_principal_id":"Bob"}',$6)`,
        [key, tenant, kind, name, JSON.stringify(kind === 'mcp' ? inputs : []), kind === 'agent'],
      );
    for (const key of [s1, s2])
      await root.query(
        "INSERT INTO control_user_secrets(id,tenant_id,principal_id,name,k8s_name) VALUES($1,$2,'Bob',$3,$3)",
        [key, tenant, 's-' + key],
      );
    const { dispatch } = require('./admin-http').createAdminHandlers({
      client: c,
      authenticate: () => ({ ok: true, actor: 'ops' }),
    });
    const headers = { 'x-aura-tenant-id': tenant, 'x-aura-principal-id': 'Bob' };
    const v2 = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,inputs,created_at)
      VALUES ($1,$2,'mcp','Notion','2','app:run','test','test',$3,now()+interval '1 day')`,
      [v2, tenant, JSON.stringify([{ name: 'locked', type: 'string', required: true }])],
    );
    const visible = async () =>
      (await dispatch({ path: '/v1/sources', headers })).body.sources.map((s) => s.id);
    assert.deepEqual(await visible(), [m]);
    await root.query('UPDATE source_meta SET config=\'{"locked":"ok"}\' WHERE id=$1', [v2]);
    assert.deepEqual(await visible(), [v2]);
    await root.query(
      "INSERT INTO control_input_bindings(tenant_id,principal_id,source_meta_id,source_name,input_name,user_secret_id) VALUES($1,'Bob',$2,'Notion','token',$3)",
      [tenant, m, s1],
    );
    const { inventory, migrate } = require('./context-migration');
    process.env.AURA_CONTEXT_OVERLAY_TENANTS = '';
    assert.equal((await inventory(c, tenant)).context_review, '1');
    const plan = [{ principal_id: 'Bob', source_meta_id: m, context_agent_id: a, input_names: ['token'] }];
    assert.equal((await migrate(c, tenant, plan))[0].status, 'validated');
    assert.equal((await inventory(c, tenant)).scoped_overlays, '0');
    await root.query(
      "INSERT INTO control_source_acl(tenant_id,source_meta_id,resource_kind,visibility) VALUES($1,$2,'mcp','tenant')",
      [tenant, m],
    );
    process.env.AURA_ACL_ENFORCE = '1';
    assert.equal((await migrate(c, tenant, plan, true))[0].status, 'created');
    const probe = createPoolerLookup(c);
    const call = {
      tenant_id: tenant,
      principal: { id: 'Bob', tenant_id: tenant },
      name: 'Notion',
      kind: 'mcp',
      version: '1',
    };
    const legacy = await probe(call);
    process.env.AURA_CONTEXT_OVERLAY_TENANTS = tenant;
    const migrated = await probe({ ...call, via_agent: true, context_agent_id: a });
    assert.equal(migrated.bindings.token.secret_ref, legacy.bindings.token.secret_ref);
    assert.equal((await probe({ ...call, via_agent: true, context_agent_id: b })).bindings.token, undefined);
    process.env.AURA_CONTEXT_OVERLAY_TENANTS = '';
    assert.equal((await probe(call)).bindings.token.secret_ref, legacy.bindings.token.secret_ref);
    assert.equal((await inventory(c, tenant)).scoped_overlays, '1');
    await root.query('DELETE FROM control_overlays WHERE tenant_id=$1', [tenant]);
    process.env.AURA_ACL_ENFORCE = '0';
    process.env.AURA_CONTEXT_OVERLAY_TENANTS = tenant;
    await root.query('DELETE FROM control_input_bindings WHERE tenant_id=$1', [tenant]);
    const src = { id: m, kind: 'mcp', inputs },
      agent = (key) => ({ id: key, kind: 'agent', tenant_id: tenant });
    const assign = (x, key, secret, revision = '0') =>
      save(
        x,
        tenant,
        'Bob',
        src,
        agent(key),
        { bindings: { token: { user_secret_id: secret } }, revision },
        'ops',
      );
    assert.deepEqual(
      (await Promise.all([assign(c, a, s1), assign(d, a, s1)])).map((r) => r.status).sort(),
      [200, 409],
    );
    assert.equal((await assign(c, b, s2)).status, 200);
    assert.equal(
      (
        await save(
          c,
          tenant,
          'Bob',
          src,
          agent(b),
          { revision: '1', bindings: { timeout: { value: 0 } } },
          'ops',
        )
      ).status,
      200,
    );
    if (process.env.AURA_SQLX_TEST === '1') {
      await root.query(
        "INSERT INTO control_source_acl(tenant_id,source_meta_id,resource_kind,visibility,owner_principal) VALUES($1,$2,'agent','private','Bob')",
        [tenant, b],
      );
      require('node:child_process').execFileSync(
        'cargo',
        [
          'test',
          '--locked',
          '--offline',
          '-p',
          'aura-control',
          '--lib',
          'live_context_fixture',
          '--',
          '--ignored',
        ],
        {
          cwd: __dirname,
          stdio: 'inherit',
          env: {
            ...process.env,
            TEST_SCOPE: scope,
            TEST_A: a,
            TEST_B: b,
            TEST_S1: s1,
            TEST_S2: s2,
            AURA_ACL_ENFORCE: '1',
          },
        },
      );
    }
    const lookup = createPoolerLookup(c);
    const draft = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,config,ephemeral)
       VALUES($1,$2,'agent','draft','1','aura:createAgent','test','test',
       '{"tools":[{"server":"Notion","version":"1"}],"owner_principal_id":"Bob"}',true)`,
      [draft, tenant],
    );
    const put = (key) =>
      putMyInputs(c, tenant, 'Bob', m, {
        context_agent_id: draft,
        bindings: { token: { user_secret_id: key } },
      });
    assert.equal((await put(s1)).status, 200);
    assert.equal((await put(s2)).status, 200);
    const publish = { path: '/v1/sources/' + draft + '/publish', method: 'POST' };
    assert.equal(
      (await dispatch({ ...publish, headers: { ...headers, 'x-aura-principal-id': 'Alice' } })).status,
      403,
    );
    assert.equal((await dispatch({ ...publish, headers })).status, 200);
    assert.equal((await put(s2)).status, 200);
    assert.equal((await put(s1)).status, 403);
    await root.query('DELETE FROM source_meta WHERE id=$1', [draft]);
    const shared = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,config)
      VALUES($1,$2,'agent','shared','1','aura:createAgent','test','test',
      '{"tools":[{"server":"Notion","version":"1"}],"visibility":"tenant"}')`,
      [shared, tenant],
    );
    const setup = (key) => ({ context_agent_id: shared, bindings: { token: { user_secret_id: key } } });
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s1))).status, 200);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s1))).status, 200);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s2))).status, 403);
    assert.equal(
      (await putMyInputs(c, tenant, 'Bob', m, { context_agent_id: shared, bindings: { token: null } }))
        .status,
      403,
    );
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, { bindings: setup(s2).bindings })).status, 403);
    assert.equal((await putMyInputs(c, tenant, 'Alice', m, setup(s1))).status, 403);
    await root.query('DELETE FROM source_meta WHERE id=$1', [shared]);
    const req = { tenant_id: tenant, principal: { id: 'Bob' }, name: 'Notion', kind: 'mcp', version: '1' };
    const resolve = (key) => lookup({ ...req, via_agent: true, context_agent_id: key });
    const reads = [];
    const select = async (key) =>
      require('../secrets-resolver/select-inputs').selectInputs(
        {
          inputs,
          bindings: (await resolve(key)).bindings,
          cfg: {},
          secretRefs: { token: 'k8s:secret/aura-mcp-secrets/public#token' },
        },
        {
          reader: {
            async read(ns, name) {
              reads.push(name);
              return { value: 'test' };
            },
          },
        },
      );
    await select(a);
    await select(b);
    assert.deepEqual(reads, ['s-' + s1, 's-' + s2]);
    assert.ok((await resolve(a)).bindings.token.secret_ref.includes(s1));
    assert.ok((await resolve(b)).bindings.token.secret_ref.includes(s2));
    assert.equal((await resolve(b)).bindings.timeout.value, 0);
    assert.deepEqual((await lookup(req)).bindings, {});
    await assert.rejects(resolve(null), /invalid_context/);
    await assert.rejects(resolve(m), /context_denied/);
    assert.equal(
      (
        await putMyInputs(c, tenant, 'Bob', m, {
          context_agent_id: b,
          bindings: { token: { user_secret_id: s1 } },
        })
      ).status,
      403,
    );
    assert.equal((await deleteMySecret(c, {}, tenant, 'Bob', s2, true)).status, 409);
    assert.equal((await withTenantTx(c, platform, (x) => list(x, tenant, m))).length, 0);
    await assert.rejects(root.query('DELETE FROM control_user_secrets WHERE id=$1', [s1]), (err) =>
      ['23503', '23001'].includes(err.code),
    );
    const insert = (srcId, kind, ctx) =>
      root.query(
        "INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,kind,context_agent_id) VALUES($1,'Alice',$2,$3,$4) RETURNING id",
        [tenant, srcId, kind, ctx],
      );
    await assert.rejects(insert(m, 'mcp', null), { code: '23514' });
    await assert.rejects(insert(m, 'mcp', m), { code: '23503' });
    await assert.rejects(insert(a, 'agent', b), { code: '23514' });
    const own = await insert(a, 'agent', null);
    await assert.rejects(insert(a, 'agent', null), { code: '23505' });
    await assert.rejects(
      root.query("INSERT INTO control_overlay_bindings VALUES($1,'Alice',$2,'key',$3,NULL,false)", [
        tenant,
        own.rows[0].id,
        s1,
      ]),
      { code: '23503' },
    );
    await root.query("UPDATE source_meta SET created_at=now()-interval '10 days' WHERE id=$1", [a]);
    const gc = await dispatch({ headers, method: 'POST', path: '/v1/sources/ephemeral/gc', body: {} });
    assert.deepEqual(gc.body.retired, [a]);
    assert.equal((await withTenantTx(c, tenant, (x) => list(x, tenant, m))).length, 1);
    await root.query('UPDATE source_meta SET tenant_id=$1 WHERE id=$2', [platform, m]);
    await root.query(
      "INSERT INTO control_source_acl(tenant_id,source_meta_id,resource_kind,visibility) VALUES($1,$2,'mcp','global')",
      [platform, m],
    );
    await select(b);
    assert.equal(reads.at(-1), 's-' + s2);
    assert.equal((await withTenantTx(c, tenant, (x) => list(x, tenant, m))).length, 1);
    await root.query('DELETE FROM source_meta WHERE id=$1', [a]);
    assert.equal((await withTenantTx(c, tenant, (x) => list(x, tenant, m))).length, 1);
    assert.equal((await root.query('SELECT id FROM control_user_secrets')).rowCount, 2);
    console.log('context-postgres: PASS');
  } finally {
    await root.query(`ROLLBACK; DROP SCHEMA IF EXISTS ${scope} CASCADE; DROP ROLE IF EXISTS ${scope}`);
    await Promise.all(clients.map((x) => x.end()));
  }
}
run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
