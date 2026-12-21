'use strict';

const assert = require('assert');
const {
  listPrincipals,
  upsertPrincipal,
  patchPrincipal,
  listGroups,
  createGroup,
  deleteGroup,
  listGroupMembers,
  putGroupMember,
  deleteGroupMember,
  getSourceAcl,
  putSourceAcl,
  deleteSourceAclRow,
} = require('./acl-admin');

const TENANT = '11111111-1111-4111-8111-111111111111';
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MCP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

function createStore() {
  const principals = [];
  const groups = [];
  const members = [];
  const sources = [
    { id: AGENT, tenant_id: TENANT, kind: 'agent', status: 'active', config: {} },
    { id: MCP, tenant_id: TENANT, kind: 'mcp', status: 'active', config: {} },
  ];
  const acls = [];
  const audits = [];
  let uuidSeq = 0;
  const nextId = () => {
    uuidSeq += 1;
    const n = String(uuidSeq).padStart(12, '0');
    return `eeeeeeee-eeee-4eee-8eee-${n}`;
  };

  const client = {
    async query(text, params = []) {
      if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') {
        return { rows: [] };
      }
      if (/set_config\('app\.tenant_id'/.test(text)) {
        return { rows: [{ set_config: params[0] }] };
      }
      if (/FROM control_principals/.test(text) && /ORDER BY/.test(text)) {
        return {
          rows: principals
            .filter((p) => p.tenant_id === params[0])
            .map((p) => ({
              principal_id: p.principal_id,
              display_name: p.display_name,
              email: p.email,
            })),
        };
      }
      if (/INSERT INTO control_principals/.test(text) && /ON CONFLICT/.test(text)) {
        const [tenantId, principalId, displayName, email] = params;
        let row = principals.find(
          (p) => p.tenant_id === tenantId && p.principal_id === principalId
        );
        if (row) {
          if (displayName != null) row.display_name = displayName;
          if (email !== undefined && email !== null) row.email = email;
          return {
            rows: [
              {
                principal_id: row.principal_id,
                display_name: row.display_name,
                email: row.email,
              },
            ],
          };
        }
        row = {
          tenant_id: tenantId,
          principal_id: principalId,
          display_name: displayName,
          email: email ?? null,
        };
        principals.push(row);
        return {
          rows: [
            {
              principal_id: row.principal_id,
              display_name: row.display_name,
              email: row.email,
            },
          ],
        };
      }
      if (/INSERT INTO control_principals/.test(text) && /DO NOTHING/.test(text)) {
        const [tenantId, principalId] = params;
        if (
          !principals.find(
            (p) => p.tenant_id === tenantId && p.principal_id === principalId
          )
        ) {
          principals.push({
            tenant_id: tenantId,
            principal_id: principalId,
            display_name: principalId,
            email: null,
          });
        }
        return { rows: [] };
      }
      if (/UPDATE control_principals SET/.test(text)) {
        const row = principals.find(
          (p) => p.tenant_id === params[0] && p.principal_id === params[1]
        );
        if (!row) return { rows: [] };
        // params after tenant/pid are field values in order of SET clauses
        let i = 2;
        if (/display_name =/.test(text)) {
          row.display_name = params[i++];
        }
        if (/email =/.test(text)) {
          row.email = params[i++];
        }
        return {
          rows: [
            {
              principal_id: row.principal_id,
              display_name: row.display_name,
              email: row.email,
            },
          ],
        };
      }
      if (/FROM control_groups/.test(text) && /ORDER BY name/.test(text)) {
        return {
          rows: groups
            .filter((g) => g.tenant_id === params[0])
            .map((g) => ({ id: g.id, name: g.name })),
        };
      }
      if (/INSERT INTO control_groups/.test(text)) {
        if (groups.some((g) => g.tenant_id === params[0] && g.name === params[1])) {
          const err = new Error('duplicate');
          err.code = '23505';
          throw err;
        }
        const id = nextId();
        groups.push({ id, tenant_id: params[0], name: params[1] });
        return { rows: [{ id, name: params[1] }] };
      }
      if (/DELETE FROM control_groups/.test(text)) {
        const idx = groups.findIndex(
          (g) => g.tenant_id === params[0] && g.id === params[1]
        );
        if (idx < 0) return { rows: [] };
        const [g] = groups.splice(idx, 1);
        for (let i = members.length - 1; i >= 0; i--) {
          if (members[i].group_id === g.id) members.splice(i, 1);
        }
        return { rows: [{ id: g.id }] };
      }
      if (/FROM control_groups WHERE/.test(text) && /LIMIT 1/.test(text)) {
        const g = groups.find((x) => x.tenant_id === params[0] && x.id === params[1]);
        return { rows: g ? [{ id: g.id }] : [] };
      }
      if (/FROM control_group_members/.test(text) && /ORDER BY/.test(text)) {
        return {
          rows: members
            .filter((m) => m.tenant_id === params[0] && m.group_id === params[1])
            .map((m) => ({ principal_id: m.principal_id })),
        };
      }
      if (/INSERT INTO control_group_members/.test(text)) {
        if (
          !members.find(
            (m) => m.group_id === params[1] && m.principal_id === params[2]
          )
        ) {
          members.push({
            tenant_id: params[0],
            group_id: params[1],
            principal_id: params[2],
          });
        }
        return { rows: [] };
      }
      if (/DELETE FROM control_group_members/.test(text)) {
        const idx = members.findIndex(
          (m) =>
            m.tenant_id === params[0] &&
            m.group_id === params[1] &&
            m.principal_id === params[2]
        );
        if (idx < 0) return { rows: [] };
        const [m] = members.splice(idx, 1);
        return { rows: [{ principal_id: m.principal_id }] };
      }
      if (/FROM source_meta/.test(text) && /LIMIT 1/.test(text) && /kind, status/.test(text)) {
        const s = sources.find((x) => x.tenant_id === params[0] && x.id === params[1]);
        return {
          rows: s ? [{ id: s.id, kind: s.kind, status: s.status }] : [],
        };
      }
      if (/SELECT config FROM source_meta/.test(text)) {
        const s = sources.find((x) => x.tenant_id === params[0] && x.id === params[1]);
        return { rows: s ? [{ config: s.config }] : [] };
      }
      if (/UPDATE source_meta SET config/.test(text)) {
        const s = sources.find((x) => x.tenant_id === params[0] && x.id === params[1]);
        if (s) s.config = JSON.parse(params[2]);
        return { rows: [] };
      }
      if (/FROM control_source_acl/.test(text) && /ORDER BY created_at/.test(text)) {
        return {
          rows: acls
            .filter(
              (a) => a.tenant_id === params[0] && a.source_meta_id === params[1]
            )
            .map((a) => ({
              id: a.id,
              resource_kind: a.resource_kind,
              visibility: a.visibility,
              owner_principal: a.owner_principal,
              group_id: a.group_id,
              principal_id: a.principal_id,
            })),
        };
      }
      if (/DELETE FROM control_source_acl/.test(text) && /resource_kind = 'agent'/.test(text)) {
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
      if (/DELETE FROM control_source_acl/.test(text) && /resource_kind = 'mcp'/.test(text) && /source_meta_id = \$2/.test(text) && !/AND id =/.test(text)) {
        for (let i = acls.length - 1; i >= 0; i--) {
          if (
            acls[i].tenant_id === params[0] &&
            acls[i].source_meta_id === params[1] &&
            acls[i].resource_kind === 'mcp'
          ) {
            acls.splice(i, 1);
          }
        }
        return { rows: [] };
      }
      if (/DELETE FROM control_source_acl/.test(text) && /AND id =/.test(text)) {
        const idx = acls.findIndex(
          (a) =>
            a.tenant_id === params[0] &&
            a.source_meta_id === params[1] &&
            a.id === params[2] &&
            a.resource_kind === 'mcp'
        );
        if (idx < 0) return { rows: [] };
        const [a] = acls.splice(idx, 1);
        return { rows: [{ id: a.id }] };
      }
      if (/INSERT INTO control_source_acl/.test(text) && /'agent'/.test(text)) {
        const row = {
          id: nextId(),
          tenant_id: params[0],
          source_meta_id: params[1],
          resource_kind: 'agent',
          visibility: params[2],
          owner_principal: params[3],
          group_id: params[4],
          principal_id: null,
        };
        acls.push(row);
        return {
          rows: [
            {
              id: row.id,
              visibility: row.visibility,
              owner_principal: row.owner_principal,
              group_id: row.group_id,
            },
          ],
        };
      }
      if (/INSERT INTO control_source_acl/.test(text) && /'mcp'/.test(text)) {
        const row = {
          id: ACL_ID,
          tenant_id: params[0],
          source_meta_id: params[1],
          resource_kind: 'mcp',
          visibility: 'private',
          owner_principal: null,
          principal_id: params[2],
          group_id: params[3],
        };
        acls.push(row);
        return {
          rows: [
            {
              id: row.id,
              principal_id: row.principal_id,
              group_id: row.group_id,
            },
          ],
        };
      }
      if (/INSERT INTO control_audit/.test(text)) {
        audits.push({ action: params[2], resource_id: params[4] });
        return { rows: [] };
      }
      if (/to_regclass\('control_principal_delegations'\)/.test(text)) return { rows: [{ ok: true }] };
      if (/FROM control_principal_delegations WHERE principal_id = \$1/.test(text)) {
        return { rows: params[0] === DELEGATED ? [{ principal_id: DELEGATED, on_behalf_of: 'alice' }] : [] };
      }
      throw new Error(`unexpected SQL: ${text}`);
    },
  };
  return { client, principals, groups, members, acls, audits };
}

const DELEGATED = '7f3c0000-0000-4000-8000-000000000001';

async function main() {
  const { client } = createStore();

  // A delegated principal's id is reserved: no ordinary principal or member may take it.
  const reserved = await upsertPrincipal(client, TENANT, 'ops', { principal_id: DELEGATED });
  assert.deepStrictEqual([reserved.status, reserved.body.error], [409, 'principal_reserved']);

  const up = await upsertPrincipal(client, TENANT, 'ops', {
    principal_id: 'alice',
    display_name: 'Alice',
  });
  assert.strictEqual(up.status, 200);
  assert.strictEqual(up.body.principal.display_name, 'Alice');

  const patched = await patchPrincipal(client, TENANT, 'ops', 'alice', {
    display_name: 'Alice A',
  });
  assert.strictEqual(patched.body.principal.display_name, 'Alice A');

  const listed = await listPrincipals(client, TENANT);
  assert.strictEqual(listed.body.principals.length, 1);

  const g = await createGroup(client, TENANT, 'ops', { name: 'eng' });
  assert.strictEqual(g.status, 201);
  const groupId = g.body.group.id;
  const putM = await putGroupMember(client, TENANT, 'ops', groupId, 'alice');
  assert.strictEqual(putM.status, 200);
  const mems = await listGroupMembers(client, TENANT, groupId);
  assert.strictEqual(mems.body.members.length, 1);

  const agentAcl = await putSourceAcl(client, TENANT, 'ops', AGENT, {
    visibility: 'private',
    owner_principal: 'alice',
  });
  assert.strictEqual(agentAcl.status, 200);
  assert.strictEqual(agentAcl.body.acl.visibility, 'private');

  const got = await getSourceAcl(client, TENANT, AGENT);
  assert.strictEqual(got.body.acl.owner_principal, 'alice');

  const mcpAcl = await putSourceAcl(client, TENANT, 'ops', MCP, {
    grants: [{ principal_id: 'alice' }],
  });
  assert.strictEqual(mcpAcl.status, 200);
  assert.strictEqual(mcpAcl.body.acl.grants.length, 1);

  const delGrant = await deleteSourceAclRow(
    client,
    TENANT,
    'ops',
    MCP,
    mcpAcl.body.acl.grants[0].id
  );
  assert.strictEqual(delGrant.status, 200);

  await deleteGroupMember(client, TENANT, 'ops', groupId, 'alice');
  const delG = await deleteGroup(client, TENANT, 'ops', groupId);
  assert.strictEqual(delG.status, 200);

  const groupsLeft = await listGroups(client, TENANT);
  assert.strictEqual(groupsLeft.body.groups.length, 0);

  console.log('acl-admin.selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
