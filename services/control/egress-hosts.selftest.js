'use strict';

const assert = require('assert');
const { MAX_HOSTS, normalizeEgressHost, normalizeEgressHosts, egressHostOfUrl } = require('./egress-hosts');
const { cases } = require('./testdata/egress-hosts.cases.json');

for (const c of cases) {
  if (c.error) assert.throws(() => normalizeEgressHost(c.in), { code: c.error }, c.in);
  else assert.strictEqual(normalizeEgressHost(c.in), c.out, c.in);
}
assert.deepStrictEqual(normalizeEgressHosts(['b.com', 'a.com', 'B.com:443']), ['a.com:443', 'b.com:443']);
assert.throws(() => normalizeEgressHosts('a.com'), { code: 'egress_hosts_invalid' });
assert.throws(
  () => normalizeEgressHosts(Array.from({ length: MAX_HOSTS + 1 }, (_, i) => `h${i}.com`)),
  { code: 'egress_hosts_invalid' }
);
assert.strictEqual(egressHostOfUrl('https://mcp.example.com/rpc?x=1'), 'mcp.example.com:443');
assert.strictEqual(egressHostOfUrl('https://mcp.example.com:8443/'), 'mcp.example.com:8443');
for (const u of ['http://sql-mcp.sql-mcp.svc.cluster.local:8080/mcp', 'https://a.b.svc/', 'http://mcp.example.com/', 'nope', undefined]) {
  assert.strictEqual(egressHostOfUrl(u), null, String(u));
}
console.log('egress-hosts.selftest: PASS');
