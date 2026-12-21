'use strict';

// Legacy bindings → overlays (deploy/docs/overlay.md §7.3).
// Run using Control's DB role, never a BYPASSRLS account. No plaintext output.
//   node overlay-migration.js TENANT                       inventory only (counts, no values)
//   node overlay-migration.js TENANT reviewed.json         validate the reviewed mappings
//   node overlay-migration.js TENANT reviewed.json --apply create them (never overwrites)
// A mapping row: { principal_id, source_meta_id, input_names, agent_source_id? }.
// Without agent_source_id the values become S's own overlay (direct MCP calls); with it they
// go to the delegated principal P(S, agent). Nothing is fanned out to agents automatically.
const { withTenantTx } = require('./tenant-tx');
const { findVisibleSourceById } = require('./inputs-admin');
const { declaresTool } = require('./pooler-lookup');
const overlays = require('./overlays');

async function inventory(client, tenant) {
  return withTenantTx(
    client,
    tenant,
    async (c) =>
      (
        await c.query(
          `
    SELECT
      (SELECT count(*) FROM user_meta WHERE tenant_id=$1) legacy_overlays,
      (SELECT count(*) FROM control_overlays WHERE tenant_id=$1) overlays,
      (SELECT count(*) FROM control_principal_delegations WHERE tenant_id=$1) delegated_principals,
      count(*) legacy_bindings, count(b.user_secret_id) personal_refs,
      count(*) FILTER (WHERE u.config ? b.input_name OR u.secrets_ref IS NOT NULL) conflicts,
      count(*) FILTER (WHERE b.kind='mcp') agent_review
    FROM control_input_bindings b LEFT JOIN user_meta u
      USING(tenant_id,principal_id,source_meta_id)
    WHERE b.tenant_id=$1`,
          [tenant],
        )
      ).rows[0],
  );
}

async function legacyBindings(client, tenant, pid, id, names) {
  return withTenantTx(client, tenant, async (c) => {
    const rows = await c.query(
      `SELECT b.input_name,b.user_secret_id,b.value,
      u.config ? b.input_name OR u.secrets_ref IS NOT NULL AS conflict
      FROM control_input_bindings b LEFT JOIN user_meta u USING(tenant_id,principal_id,source_meta_id)
      WHERE b.tenant_id=$1 AND b.principal_id=$2 AND b.source_meta_id=$3 AND b.input_name=ANY($4::text[])`,
      [tenant, pid, id, names],
    );
    if (rows.rows.length !== names.length || rows.rows.some((r) => r.conflict))
      throw Error('manual_review_required');
    return Object.fromEntries(
      rows.rows.map((r) => [
        r.input_name,
        r.user_secret_id ? { user_secret_id: r.user_secret_id } : { value: r.value },
      ]),
    );
  });
}

// Explicitly reviewed mappings only. No inference from tools, no automatic fan-out.
async function migrate(client, tenant, mappings, apply = false) {
  if (apply && !require('./acl-enforce').enforceFromEnv()) throw Error('acl_required');
  if (overlays.enabled(tenant)) throw Error('tenant_already_enabled');
  const results = [];
  for (const {
    principal_id: pid,
    source_meta_id: id,
    agent_source_id: agentId,
    input_names: names,
  } of mappings) {
    const src = await findVisibleSourceById(client, tenant, pid, id);
    const agent = agentId ? await findVisibleSourceById(client, tenant, pid, agentId) : null;
    if (!src || !Array.isArray(names) || !names.length) throw Error('invalid_mapping');
    if (agentId && (src.kind !== 'mcp' || agent?.kind !== 'agent' || !declaresTool(agent, src)))
      throw Error('invalid_mapping');
    const bindings = await legacyBindings(client, tenant, pid, id, names);
    // Apply never overwrites (revision 0). A dry run validates against whatever exists now and
    // issues nothing: an agent mapping whose P is not issued yet validates as S (same owner).
    let who = agent ? await withTenantTx(client, tenant, (c) => overlays.delegatedPrincipal(c, tenant, pid, agent.id)) : pid;
    let via = who && agent ? agent : null;
    if (apply && agent && !who) {
      who = await withTenantTx(client, tenant, (c) => overlays.ensureDelegation(c, tenant, pid, agent.id));
      via = agent;
    }
    if (!who) who = pid;
    const [cur] = apply ? [] : await withTenantTx(client, tenant, (c) => overlays.list(c, tenant, src.id, who));
    const result = await overlays.save(
      client,
      tenant,
      who,
      src,
      { bindings, revision: apply ? '0' : cur?.revision ?? '0' },
      'overlay-migration',
      { dryRun: !apply, agent: via },
    );
    if (result.status !== 200) throw Error(result.body.error);
    results.push({
      source_meta_id: id,
      agent_source_id: agentId || null,
      fields: names.length,
      status: apply ? 'created' : 'validated',
    });
  }
  return results;
}

module.exports = { inventory, migrate };
if (require.main === module) {
  const client = new (require('pg').Client)();
  const [tenant, file, flag] = process.argv.slice(2);
  (async () => {
    await client.connect();
    try {
      console.log(await inventory(client, tenant));
      if (file)
        console.log(
          await migrate(
            client,
            tenant,
            JSON.parse(require('node:fs').readFileSync(file, 'utf8')),
            flag === '--apply',
          ),
        );
    } finally {
      await client.end();
    }
  })().catch((err) => {
    console.error('migration failed', err.message || 'review_mapping');
    process.exitCode = 1;
  });
}
