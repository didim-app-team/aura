'use strict';

const assert = require('assert');
const {
  getMe,
  patchMe,
  listMyGroups,
  setSourceVisibility,
  summarizeSourceForList,
} = require('./self-service');

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function createStore() {
  const principals = [];
  const groups = [{ id: GID, tenant_id: TENANT, name: 'eng' }];
  const members = [{ tenant_id: TENANT, group_id: GID, principal_id: 'alice' }];
  const sources = [
    {
      id: AGENT,
      tenant_id: TENANT,
      kind: 'agent',
      status: 'active',
      config: { owner_principal_id: 'alice', visibility: 'private' },
    },
  ];
  const acls = [];
  const audits = [];
  let guc = null;

  const client = {
    principals,
    groups,
    members,
    sources,
    acls,
    audits,
    async query(text, params = []) {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
        if (text !== 'BEGIN') guc = null;
        return { rows: [] };
      }
      if (/set_config\('app\.tenant_id'/.test(text)) {
        guc = params[0];
        return { rows: [{ set_config: params[0] }] };
      }
      if (/FROM control_principals/.test(text) && /LIMIT 1/.test(text)) {
        const row = principals.find(
          (p) => p.tenant_id === params[0] && p.principal_id === params[1]
        );
        return { rows: row ? [row] : [] };
      }
      if (/INSERT INTO control_principals/.test(text)) {
        const [tenantId, principalId, displayName] = params;
        let row = principals.find(
          (p) => p.tenant_id === tenantId && p.principal_id === principalId
        );
        if (row) {
          if (displayName != null) row.display_name = displayName;
          return { rows: [row] };
        }
        row = {
          tenant_id: tenantId,
          principal_id: principalId,
          display_name: displayName,
          email: null,
        };
        principals.push(row);
        return { rows: [row] };
      }
      if (/JOIN control_groups/.test(text)) {
        const rows = members
          .filter((m) => m.tenant_id === params[0] && m.principal_id === params[1])
          .map((m) => {
            const g = groups.find((x) => x.id === m.group_id);
            return { id: g.id, name: g.name };
          });
        return { rows };
      }
      if (/FROM control_source_acl/.test(text) && /owner_principal/.test(text)) {
        const row = acls.find(
          (a) =>
            a.tenant_id === params[0] &&
            a.source_meta_id === params[1] &&
            a.resource_kind === 'agent'
        );
        return { rows: row ? [{ owner_principal: row.owner_principal }] : [] };
      }
      if (/FROM source_meta/.test(text) && /LIMIT 1/.test(text)) {
        const row = sources.find((s) => s.tenant_id === params[0] && s.id === params[1]);
        return { rows: row ? [{ ...row }] : [] };
      }
      if (/UPDATE source_meta SET config/.test(text)) {
        const row = sources.find((s) => s.tenant_id === params[0] && s.id === params[1]);
        if (row) row.config = JSON.parse(params[2]);
        return { rows: [] };
      }
      if (/DELETE FROM control_source_acl/.test(text)) {
        for (let i = acls.length - 1; i >= 0; i--) {
          if (
            acls[i].tenant_id === params[0] &&
            acls[i].source_meta_id === params[1] &&
            acls[i].resource_kind === 'agent'
          ) {
            acls.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/INSERT INTO control_source_acl/.test(text)) {
        acls.push({
          tenant_id: params[0],
          source_meta_id: params[1],
          resource_kind: 'agent',
          visibility: params[2],
          owner_principal: params[3],
          group_id: params[4],
        });
        return { rows: [] };
      }
      if (/INSERT INTO control_audit/.test(text)) {
        audits.push({
          action: params[2],
          resource_id: params[4],
          reason: params[5],
        });
        return { rows: [] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return client;
}

async function main() {
  const client = createStore();
  const me = await getMe(client, TENANT, 'alice');
  assert.strictEqual(me.status, 200);
  assert.strictEqual(me.body.principal.principal_id, 'alice');

  const patched = await patchMe(client, TENANT, 'alice', { display_name: 'Alice' });
  assert.strictEqual(patched.body.principal.display_name, 'Alice');

  const groups = await listMyGroups(client, TENANT, 'alice');
  assert.strictEqual(groups.body.groups.length, 1);
  assert.strictEqual(groups.body.groups[0].name, 'eng');

  const vis = await setSourceVisibility(client, TENANT, 'alice', AGENT, {
    visibility: 'public',
  });
  assert.strictEqual(vis.status, 200);
  assert.strictEqual(vis.body.source.visibility, 'tenant');

  const globalDenied = await setSourceVisibility(client, TENANT, 'alice', AGENT, {
    visibility: 'global',
  });
  assert.strictEqual(globalDenied.status, 400);
  assert.strictEqual(globalDenied.body.error, 'visibility_global_forbidden');

  const denied = await setSourceVisibility(client, TENANT, 'bob', AGENT, {
    visibility: 'private',
  });
  assert.strictEqual(denied.status, 403);

  const summed = summarizeSourceForList({
    id: AGENT,
    kind: 'agent',
    config: { visibility: 'group', owner_principal_id: 'alice', goal: 'x', display_name: ' 노션 비서 ' },
  });
  assert.strictEqual(summed.visibility, 'group');
  assert.strictEqual(summed.owner_principal_id, 'alice');
  assert.strictEqual(summed.goal, 'x');
  assert.strictEqual(summed.display_name, '노션 비서');
  assert.ok(!('display_name' in summarizeSourceForList({ id: AGENT, config: { display_name: ' ' } })));
  assert.strictEqual(summed.config, undefined);

  // icon: only allowlisted stems of agent rows reach the list.
  const sum = (config, kind = 'agent') => summarizeSourceForList({ id: AGENT, kind, config });
  const stems = require('fs')
    .readdirSync(require('path').join(__dirname, '../chat-ui/src/assets/icons/agent/card'))
    .filter((f) => f.endsWith('.svg'))
    .map((f) => f.slice(0, -4));
  assert.strictEqual(stems.length, 13);
  for (const icon of stems) assert.strictEqual(sum({ icon }).icon, icon);
  for (const icon of [undefined, '', 'https://x.test/a.svg', '<svg/>', 'chart.svg', 7, { a: 1 }]) {
    assert.ok(!('icon' in sum({ icon })));
  }
  assert.ok(!('icon' in sum({ icon: 'chart' }, 'mcp')));
  assert.deepStrictEqual(sum({ replaces: [GID, 'secret', 3] }).replaces, [GID]);
  assert.ok(!('replaces' in sum({ replaces: 'x' })));
  assert.ok(!('replaces' in sum({ replaces: [GID] }, 'mcp')));

  // Saved edits of a published agent last seven days.
  const { draftView } = require('./agent-versions');
  const saved = [{ id: 'd', name: 'bot', created_at: new Date(0), config: { edit_of: GID, edit_seq: 1, goal: 'g', system_prompt: 'g\n\ni' } }];
  assert.strictEqual(draftView(saved, GID, 7 * 86400000 - 1).instructions, 'i');
  assert.strictEqual(draftView(saved, GID, 7 * 86400000), null);
  assert.strictEqual(draftView(saved, 'other', 0), null);
  // A draft saved before `chat_starter` existed follows its base.
  const base = { id: GID, name: 'bot', config: { chat_starter: { intro: 'hi' } } };
  assert.deepStrictEqual(draftView([base, ...saved], GID, 0).chat_starter, { intro: 'hi', questions: [] });
  const cleared = [{ ...saved[0], config: { ...saved[0].config, chat_starter: {} } }];
  assert.deepStrictEqual(draftView([base, ...cleared], GID, 0).chat_starter, { intro: '', questions: [] });

  console.log('self-service.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
