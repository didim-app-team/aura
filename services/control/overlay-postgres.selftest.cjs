// Run only against a disposable PostgreSQL instance. Uses isolated schemas and a role.
// deploy/docs/overlay.md §5 acceptance scenarios + §7.4 conversion of the PR 55 shape.
//   AURA_TEST_PG=postgres://… node overlay-postgres.selftest.cjs   (AURA_SQLX_TEST=1 adds the Rust resolve)
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { randomUUID: id } = require('node:crypto');
const { Client } = require('pg');
const overlays = require('./overlays');
const { save, list } = overlays;
const { withTenantTx } = require('./tenant-tx');
const { createPoolerLookup } = require('./pooler-lookup');
const { putMyInputs, deleteMySecret, listMySecrets } = require('./inputs-admin');

const sql = (file) => fs.readFileSync(__dirname + '/../../deploy/sql/' + file + '.sql', 'utf8');

/** The PR 55 shape (context_agent_id) converts in place: one P(S, A) per (S, A). */
async function conversion(root) {
  const scope = 'test_' + id().replaceAll('-', '');
  const tenant = id(), agent = id(), mcp = id(), secret = id();
  try {
    await root.query(`CREATE SCHEMA ${scope}; SET search_path=${scope}`);
    for (const f of ['control_meta', 'control_acl', 'control_user_secrets']) await root.query(sql(f));
    const old = execFileSync('git', ['show', 'd921d51:deploy/sql/control_context_overlays.sql'], {
      cwd: __dirname, encoding: 'utf8',
    });
    await root.query(old);
    for (const [key, kind] of [[agent, 'agent'], [mcp, 'mcp']])
      await root.query(
        `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum)
         VALUES($1,$2,$3,$3,'1','app:run','test','test')`, [key, tenant, kind]);
    await root.query(
      "INSERT INTO control_user_secrets(id,tenant_id,principal_id,name,k8s_name) VALUES($1,$2,'Bob','s','s')",
      [secret, tenant]);
    const o = await root.query(
      `INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,kind,context_agent_id)
       VALUES($1,'Bob',$2,'mcp',$3) RETURNING id`, [tenant, mcp, agent]);
    const direct = await root.query(
      "INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,kind) VALUES($1,'Bob',$2,'agent') RETURNING id",
      [tenant, agent]);
    await root.query(
      `INSERT INTO control_overlay_bindings(tenant_id,principal_id,overlay_id,input_name,user_secret_id,assigned_by_admin)
       VALUES($1,'Bob',$2,'token',$3,false)`, [tenant, o.rows[0].id, secret]);
    await root.query(
      `INSERT INTO control_overlay_bindings(tenant_id,principal_id,overlay_id,input_name,value,assigned_by_admin)
       VALUES($1,'Bob',$2,'tone','"brief"',false)`, [tenant, direct.rows[0].id]);
    await root.query(sql('control_overlays'));
    await root.query(sql('control_overlays')); // idempotent
    const d = (await root.query('SELECT * FROM control_principal_delegations')).rows;
    assert.equal(d.length, 1);
    assert.deepEqual([d[0].on_behalf_of, d[0].via_source_meta_id], ['Bob', agent]);
    const rows = (await root.query(
      `SELECT o.principal_id, o.source_meta_id, b.principal_id AS bp, b.secret_owner_id
         FROM control_overlays o JOIN control_overlay_bindings b ON b.overlay_id=o.id ORDER BY o.kind`)).rows;
    assert.deepEqual(rows.map((r) => [r.principal_id, r.bp, r.secret_owner_id]), [
      ['Bob', 'Bob', null], // the agent's own overlay stays with S
      [d[0].principal_id, d[0].principal_id, 'Bob'], // the MCP overlay moves to P(S, A), secret owner S
    ]);
    const cols = (await root.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema=$1 AND table_name='control_overlays'`, [scope])).rows.map((r) => r.column_name);
    assert.ok(!cols.includes('context_agent_id') && !cols.includes('context_kind'));
    // The secret stays pinned by the converted binding.
    await assert.rejects(root.query('DELETE FROM control_user_secrets WHERE id=$1', [secret]), { code: '23503' });
  } finally {
    await root.query(`DROP SCHEMA IF EXISTS ${scope} CASCADE; RESET search_path`);
  }
}

async function run() {
  if (!process.env.AURA_TEST_PG) throw Error('set AURA_TEST_PG to a disposable test database');
  const clients = [0, 1, 2].map(() => new Client({ connectionString: process.env.AURA_TEST_PG }));
  const [root, c, d] = clients;
  const scope = 'test_' + id().replaceAll('-', '');
  const tenant = id(), platform = id(), a = id(), b = id(), m = id(), s1 = id(), s2 = id();
  process.env.AURA_OVERLAY_TENANTS = tenant;
  process.env.AURA_PLATFORM_TENANT_ID = platform;
  process.env.AURA_ACL_ENFORCE = '0';
  await Promise.all(clients.map((x) => x.connect()));
  try {
    await conversion(root);
    await root.query(`CREATE ROLE ${scope}; CREATE SCHEMA ${scope}; SET search_path=${scope}`);
    for (const f of ['control_meta', 'control_acl', 'control_user_secrets', 'control_overlays', 'control_overlays'])
      await root.query(sql(f));
    await root.query(`GRANT USAGE ON SCHEMA ${scope} TO ${scope}; GRANT ALL ON ALL TABLES IN SCHEMA ${scope} TO ${scope};
      GRANT ALL ON ALL SEQUENCES IN SCHEMA ${scope} TO ${scope}`);
    for (const x of [c, d]) await x.query(`SET ROLE ${scope}; SET search_path=${scope}`);
    const inputs = [
      { name: 'token', secret: true, type: 'string', required: true, user_editable: true },
      { name: 'timeout', type: 'number', user_editable: false },
    ];
    for (const [key, kind, name] of [[a, 'agent', 'A'], [b, 'agent', 'B'], [m, 'mcp', 'Notion']])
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
    const tx = (fn) => withTenantTx(c, tenant, fn);
    const delegate = (who, agent) => tx((x) => overlays.ensureDelegation(x, tenant, who, agent));

    // ── Catalog: an MCP needing a locked admin value is not offered until it has one ──
    const v2 = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,inputs,created_at)
      VALUES ($1,$2,'mcp','Notion','2','app:run','test','test',$3,now()+interval '1 day')`,
      [v2, tenant, JSON.stringify([{ name: 'locked', type: 'string', required: true }])],
    );
    const visible = async () => (await dispatch({ path: '/v1/sources', headers })).body.sources.map((s) => s.id);
    assert.deepEqual(await visible(), [m]);
    await root.query('UPDATE source_meta SET config=\'{"locked":"ok"}\' WHERE id=$1', [v2]);
    assert.deepEqual(await visible(), [v2]);

    // ── Migration §7.3: legacy bindings → S's direct overlay, or P(S, A) via a reviewed mapping ──
    await root.query(
      "INSERT INTO control_input_bindings(tenant_id,principal_id,source_meta_id,source_name,input_name,user_secret_id) VALUES($1,'Bob',$2,'Notion','token',$3)",
      [tenant, m, s1],
    );
    const { inventory, migrate } = require('./overlay-migration');
    process.env.AURA_OVERLAY_TENANTS = '';
    assert.equal((await inventory(c, tenant)).agent_review, '1');
    const plan = [
      { principal_id: 'Bob', source_meta_id: m, input_names: ['token'] },
      { principal_id: 'Bob', source_meta_id: m, agent_source_id: a, input_names: ['token'] },
    ];
    assert.deepEqual((await migrate(c, tenant, plan)).map((r) => r.status), ['validated', 'validated']);
    const inv = await inventory(c, tenant);
    assert.deepEqual([inv.overlays, inv.delegated_principals], ['0', '0']); // a dry run issues nothing
    await root.query(
      "INSERT INTO control_source_acl(tenant_id,source_meta_id,resource_kind,visibility) VALUES($1,$2,'mcp','tenant')",
      [tenant, m],
    );
    await assert.rejects(migrate(c, tenant, plan, true), /acl_required/);
    process.env.AURA_ACL_ENFORCE = '1';
    assert.deepEqual((await migrate(c, tenant, plan, true)).map((r) => r.status), ['created', 'created']);
    await assert.rejects(migrate(c, tenant, plan, true), /revision_conflict/); // never overwrites
    const probe = createPoolerLookup(c);
    const call = { tenant_id: tenant, principal: { id: 'Bob', tenant_id: tenant }, name: 'Notion', kind: 'mcp', version: '1' };
    const as = (pid) => ({ ...call, principal: { id: pid, tenant_id: tenant } });
    const legacy = await probe(call);
    process.env.AURA_OVERLAY_TENANTS = tenant;
    const pa = await tx((x) => overlays.delegatedPrincipal(x, tenant, 'Bob', a));
    assert.equal((await probe(call)).bindings.token.secret_ref, legacy.bindings.token.secret_ref);
    assert.equal((await probe(as(pa))).bindings.token.secret_ref, legacy.bindings.token.secret_ref);
    assert.equal(await tx((x) => overlays.delegatedPrincipal(x, tenant, 'Bob', b)), null);
    process.env.AURA_OVERLAY_TENANTS = '';
    assert.equal((await probe(call)).bindings.token.secret_ref, legacy.bindings.token.secret_ref); // rollback
    assert.equal((await inventory(c, tenant)).overlays, '2');
    await root.query('DELETE FROM control_overlays WHERE tenant_id=$1', [tenant]);
    await root.query('DELETE FROM control_principal_delegations WHERE tenant_id=$1', [tenant]);
    process.env.AURA_ACL_ENFORCE = '0';
    process.env.AURA_OVERLAY_TENANTS = tenant;
    await root.query('DELETE FROM control_input_bindings WHERE tenant_id=$1', [tenant]);

    // ── Admin save: one overlay per (principal, version), revision-guarded ──
    const src = { id: m, kind: 'mcp', inputs };
    const agent = (key) => ({ id: key, kind: 'agent', tenant_id: tenant });
    const PA = await delegate('Bob', a);
    const PB = await delegate('Bob', b);
    assert.equal(await delegate('Bob', a), PA); // idempotent
    assert.notEqual(PA, PB);
    const assign = (x, pid, key, secret, revision = '0') =>
      save(x, tenant, pid, src, { bindings: { token: { user_secret_id: secret } }, revision }, 'ops', { agent: agent(key) });
    assert.deepEqual(
      (await Promise.all([assign(c, PA, a, s1), assign(d, PA, a, s1)])).map((r) => r.status).sort(),
      [200, 409],
    );
    assert.equal((await assign(c, PB, b, s2)).status, 200);
    assert.equal((await assign(c, PB, a, s2, '1')).body.error, 'invalid_principal'); // wrong via agent
    assert.equal((await save(c, tenant, PB, src, { revision: '1', bindings: { timeout: { value: 0 } } }, 'ops', { agent: agent(b) })).status, 200);
    // Admin HTTP: issue P, list rows as "S · via A", address by principal only.
    const del = await dispatch({ method: 'POST', path: '/v1/principals/delegations', headers, body: { on_behalf_of: 'Bob', agent_source_id: b } });
    assert.deepEqual([del.status, del.body.principal_id], [200, PB]);
    const rows = (await dispatch({ path: `/v1/sources/${m}/overlays`, headers })).body;
    assert.equal(rows.overlay_mode, true);
    assert.deepEqual(rows.overlays.map((r) => [r.principal_id, r.on_behalf_of, r.via_source_meta_id]).sort(),
      [[PA, 'Bob', a], [PB, 'Bob', b]].sort());
    const nested = await dispatch({ method: 'POST', path: '/v1/principals/delegations', headers, body: { on_behalf_of: PA, agent_source_id: b } });
    assert.ok(nested.status >= 400);
    assert.equal((await dispatch({ method: 'POST', path: '/v1/principals', headers, body: { principal_id: PA } })).body.error, 'principal_reserved');

    if (process.env.AURA_SQLX_TEST === '1') {
      await root.query(
        "INSERT INTO control_source_acl(tenant_id,source_meta_id,resource_kind,visibility,owner_principal) VALUES($1,$2,'agent','private','Bob')",
        [tenant, b],
      );
      execFileSync('cargo', ['test', '--locked', '--offline', '-p', 'aura-control', '--lib', 'live_overlay_fixture', '--', '--ignored'], {
        cwd: __dirname,
        stdio: 'inherit',
        env: { ...process.env, TEST_SCOPE: scope, TEST_PA: PA, TEST_PB: PB, TEST_B: b, TEST_S1: s1, TEST_S2: s2, AURA_ACL_ENFORCE: '1' },
      });
      await root.query('DELETE FROM control_source_acl WHERE source_meta_id=$1', [b]);
    }

    // ── Chat: a draft's values are set through the draft, then lock on publish ──
    const lookup = createPoolerLookup(c);
    const draft = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,config,ephemeral)
       VALUES($1,$2,'agent','draft','1','aura:createAgent','test','test',
       '{"tools":[{"server":"Notion","version":"1"}],"owner_principal_id":"Bob"}',true)`,
      [draft, tenant],
    );
    const put = (key) => putMyInputs(c, tenant, 'Bob', m, { bindings: { token: { user_secret_id: key } } }, draft);
    assert.equal((await put(s1)).status, 200);
    assert.equal((await put(s2)).status, 200);
    const publish = { path: '/v1/sources/' + draft + '/publish', method: 'POST' };
    assert.equal((await dispatch({ ...publish, headers: { ...headers, 'x-aura-principal-id': 'Alice' } })).status, 403);
    assert.equal((await dispatch({ ...publish, headers })).status, 200);
    assert.equal((await put(s2)).status, 200);
    assert.equal((await put(s1)).status, 403);
    await root.query('DELETE FROM source_meta WHERE id=$1', [draft]);
    assert.equal(await tx((x) => overlays.delegatedPrincipal(x, tenant, 'Bob', draft)), null); // cascade

    // ── Chat: a shared agent — first registration only, never someone else's secret ──
    const shared = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,config)
      VALUES($1,$2,'agent','shared','1','aura:createAgent','test','test',
      '{"tools":[{"server":"Notion","version":"1"}],"visibility":"tenant"}')`,
      [shared, tenant],
    );
    const setup = (key) => ({ bindings: { token: { user_secret_id: key } } });
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s1), shared)).status, 200);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s1), shared)).status, 200);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s2), shared)).status, 403);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, { bindings: { token: null } }, shared)).status, 403);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s2))).body.error, 'agent_required');
    assert.equal((await putMyInputs(c, tenant, 'Alice', m, setup(s1), shared)).body.error, 'secret_forbidden');
    const used = (await listMySecrets(c, tenant, 'Bob')).body;
    const s1Row = used.items.find((s) => s.id === s1);
    assert.equal(s1Row.overlay_mode, true);
    assert.ok(s1Row.used_by.some((u) => u.via_name === 'shared'));
    await root.query('DELETE FROM source_meta WHERE id=$1', [shared]);

    // ── Runtime: each delegated principal reads only its own overlay ──
    const req = { tenant_id: tenant, principal: { id: 'Bob' }, name: 'Notion', kind: 'mcp', version: '1' };
    const resolve = (pid) => lookup({ ...req, principal: { id: pid } });
    const reads = [];
    const select = async (pid) =>
      require('../secrets-resolver/select-inputs').selectInputs(
        {
          inputs,
          bindings: (await resolve(pid)).bindings,
          cfg: {},
          secretRefs: { token: 'k8s:secret/aura-mcp-secrets/public#token' },
        },
        { reader: { async read(ns, name) { reads.push(name); return { value: 'test' }; } } },
      );
    await select(PA);
    await select(PB);
    assert.deepEqual(reads, ['s-' + s1, 's-' + s2]);
    assert.equal((await resolve(PB)).bindings.timeout.value, 0);
    assert.deepEqual({ ...(await lookup(req)).bindings }, {}); // Bob directly: his own (empty) overlay only
    const agentRun = await lookup({ ...req, kind: 'agent', name: 'B' });
    assert.deepEqual(agentRun.tool_principal, { id: PB, tenant_id: tenant });
    await assert.rejects(lookup({ ...req, kind: 'agent', name: 'B', principal: { id: PB } }), /delegation_cannot_run_agent/);
    const narrow = id();
    await root.query(
      `INSERT INTO source_meta(id,tenant_id,kind,name,version,entrypoint,bundle_uri,checksum,config)
      VALUES($1,$2,'agent','narrow','1','aura:createAgent','test','test','{"tools":[{"server":"Slack"}],"visibility":"tenant"}')`,
      [narrow, tenant],
    );
    await assert.rejects(resolve(await delegate('Bob', narrow)), /delegation_denied/); // not a declared tool
    await assert.rejects(tx((x) => overlays.ensureDelegation(x, tenant, PA, b)), /delegation_nested/);
    assert.equal((await putMyInputs(c, tenant, 'Bob', m, setup(s1), b)).status, 403); // locked, set by admin
    assert.equal((await deleteMySecret(c, {}, tenant, 'Bob', s2, true)).status, 409); // never force-released
    assert.equal((await withTenantTx(c, platform, (x) => list(x, tenant, m))).length, 0); // RLS

    // ── Storage constraints ──
    await assert.rejects(root.query('DELETE FROM control_user_secrets WHERE id=$1', [s1]), (err) =>
      ['23503', '23001'].includes(err.code));
    const delegation = (pid, who, via) =>
      root.query('INSERT INTO control_principal_delegations(principal_id,tenant_id,on_behalf_of,via_source_meta_id) VALUES($1,$2,$3,$4)',
        [pid, tenant, who, via]);
    await assert.rejects(delegation(id(), 'Alice', m), { code: '23503' }); // via must be an agent
    await assert.rejects(delegation('Alice', 'Alice', a), { code: '23514' });
    await assert.rejects(delegation(id(), PA, a), /delegation_nested/);
    await assert.rejects(delegation(id(), 'Bob', a), { code: '23505' });
    const own = await root.query(
      "INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,kind) VALUES($1,'Alice',$2,'agent') RETURNING id",
      [tenant, a]);
    await assert.rejects(
      root.query("INSERT INTO control_overlays(tenant_id,principal_id,source_meta_id,kind) VALUES($1,'Alice',$2,'agent')", [tenant, a]),
      { code: '23505' });
    await assert.rejects( // Bob's secret cannot be bound under Alice's name
      root.query(
        `INSERT INTO control_overlay_bindings(tenant_id,principal_id,overlay_id,input_name,user_secret_id,secret_owner_id,assigned_by_admin)
         VALUES($1,'Alice',$2,'key',$3,'Alice',false)`, [tenant, own.rows[0].id, s1]),
      { code: '23503' });

    // ── GC: a retired draft takes its delegated principals (and their overlays) with it ──
    await root.query("UPDATE source_meta SET created_at=now()-interval '10 days' WHERE id=$1", [a]);
    const gc = await dispatch({ headers, method: 'POST', path: '/v1/sources/ephemeral/gc', body: {} });
    assert.deepEqual(gc.body.retired, [a]);
    assert.equal(await tx((x) => overlays.delegatedPrincipal(x, tenant, 'Bob', a)), null);
    assert.deepEqual((await tx((x) => list(x, tenant, m))).map((r) => r.principal_id), [PB]);

    // ── Platform catalog MCP: overlays stay in the caller's tenant ──
    await root.query('UPDATE source_meta SET tenant_id=$1 WHERE id=$2', [platform, m]);
    await root.query(
      "INSERT INTO control_source_acl(tenant_id,source_meta_id,resource_kind,visibility) VALUES($1,$2,'mcp','global')",
      [platform, m],
    );
    await select(PB);
    assert.equal(reads.at(-1), 's-' + s2);
    await root.query('DELETE FROM source_meta WHERE id=$1', [a]);
    assert.equal((await tx((x) => list(x, tenant, m))).length, 1);
    assert.equal((await root.query('SELECT id FROM control_user_secrets')).rowCount, 2);
    console.log('overlay-postgres: PASS');
  } finally {
    await root.query(`ROLLBACK; DROP SCHEMA IF EXISTS ${scope} CASCADE; DROP ROLE IF EXISTS ${scope}`);
    await Promise.all(clients.map((x) => x.end()));
  }
}
run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
