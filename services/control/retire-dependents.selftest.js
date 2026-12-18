'use strict';

// retire dependency check — bundle-identity.md §6 (version pins block retire).
const assert = require('assert');
const { dependsOn, findRetireDependents, retireBlocked } = require('./retire-dependents');

const NOTION_2 = { kind: 'mcp', name: 'notion', version: '2' };
const HELPER_1 = { kind: 'agent', name: 'helper', version: '1' };

function agent(id, config, extra = {}) {
  return { id, name: `a-${id}`, version: '1', config, ephemeral: false, ...extra };
}

// MCP: a server-level ref pins the version.
assert.strictEqual(dependsOn({ tools: [{ server: 'notion', version: '2' }] }, NOTION_2), true);
// Tool-level ref ({server, version, name}) pins it too.
assert.strictEqual(
  dependsOn({ tools: [{ server: 'notion', version: '2', name: 'API-post-search' }] }, NOTION_2),
  true
);
// Another version of the same server does not.
assert.strictEqual(dependsOn({ tools: [{ server: 'notion', version: '8' }] }, NOTION_2), false);
// Legacy bare names carry no version pin → not a dependency of one version.
assert.strictEqual(dependsOn({ tools: ['notion'] }, NOTION_2), false);
// A sub_agent with the MCP's name is not an MCP ref.
assert.strictEqual(dependsOn({ sub_agents: [{ name: 'notion', version: '2' }] }, NOTION_2), false);

// Agent: sub_agents pin name@version.
assert.strictEqual(dependsOn({ sub_agents: [{ name: 'helper', version: '1' }] }, HELPER_1), true);
assert.strictEqual(dependsOn({ sub_agents: [{ name: 'helper', version: '2' }] }, HELPER_1), false);
// An MCP tool with the agent's name is not a sub_agent ref.
assert.strictEqual(dependsOn({ tools: [{ server: 'helper', version: '1' }] }, HELPER_1), false);

// Config stored as JSON text; missing / malformed fields are tolerated.
assert.strictEqual(dependsOn(JSON.stringify({ tools: [{ server: 'notion', version: '2' }] }), NOTION_2), true);
assert.strictEqual(dependsOn(null, NOTION_2), false);
assert.strictEqual(dependsOn({ tools: 'notion', sub_agents: {} }, NOTION_2), false);
assert.strictEqual(dependsOn({ tools: [null, 3, { server: 'notion' }] }, NOTION_2), false);

// findRetireDependents: active, non-ephemeral agents only; never the target itself.
const agents = [
  agent('p1', { tools: [{ server: 'notion', version: '2' }], display_name: 'Notion 비서' }),
  agent('p2', { tools: [{ server: 'notion', version: '8' }] }),
  agent('draft', { tools: [{ server: 'notion', version: '2' }] }, { ephemeral: true }),
  agent('old', { tools: [{ server: 'notion', version: '2' }] }, { status: 'retired' }),
  agent('p3', { sub_agents: [{ name: 'helper', version: '1' }] }),
];
assert.deepStrictEqual(
  findRetireDependents({ target: NOTION_2, agents }).map((d) => d.id),
  ['p1']
);
const [dep] = findRetireDependents({ target: NOTION_2, agents });
assert.deepStrictEqual(dep, {
  id: 'p1',
  tenant_id: null,
  name: 'a-p1',
  version: '1',
  display_name: 'Notion 비서',
});
// A self-referencing sub_agent row does not block its own retire.
const self = agent('h1', { sub_agents: [{ name: 'helper', version: '1' }] }, { name: 'helper', version: '1' });
assert.deepStrictEqual(
  findRetireDependents({ target: HELPER_1, agents: [self, agents[4]], selfId: 'h1' }).map((d) => d.id),
  ['p3']
);
assert.deepStrictEqual(findRetireDependents({ target: NOTION_2, agents: null }), []);

// retireBlocked: 409 source_in_use unless force.
assert.strictEqual(retireBlocked({ dependents: [], force: false }), null);
assert.strictEqual(retireBlocked({ dependents: [dep], force: true }), null);
assert.deepStrictEqual(retireBlocked({ dependents: [dep], force: false }), {
  status: 409,
  body: { error: 'source_in_use', dependents: [dep] },
});

console.log('retire-dependents.selftest: PASS');
