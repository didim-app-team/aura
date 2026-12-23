'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { MANIFEST_DIR, parseEgressRules, loadEgressRules, allows } = require('./evaluate-egress');

const rules = loadEgressRules();

// What the agent/mcp Functions need.
for (const dest of [
  'nats.aura.svc.cluster.local:4222',
  'aura-llm-gateway.aura.svc.cluster.local:8080',
  'aura-control-resolve.aura.svc.cluster.local:8080',
  'aura-egress-proxy.aura.svc.cluster.local:3128',
  'rustfs.aura.svc.cluster.local:9000',
  'storagesvc.fission.svc:80',
  'kube-dns.kube-system.svc.cluster.local:53',
  'didimrag-engine.didimrag.svc.cluster.local:48082',
  'sql-mcp.sql-mcp.svc.cluster.local:8080',
  'aura-pg-pooler.aura.svc.cluster.local:5432', // checkpoint live
  'slack.com:443', // temporary: networkpolicy-external-https.yaml
]) {
  assert.strictEqual(allows(dest, rules), true, `allow ${dest}`);
}

// What a bundle must not reach.
for (const dest of [
  'aura-pg-rw.aura.svc.cluster.local:5432',
  'aura-control-admin.aura.svc.cluster.local:8080',
  'aura-gateway.aura.svc.cluster.local:8080',
  'nats.aura.svc.cluster.local:8222',
  'router-internal.fission.svc:8889',
  'didimrag-db.didimrag.svc.cluster.local:5432',
  '169.254.169.254:443',
  '169.254.169.254:80',
  '10.0.0.99:443',
  '172.20.0.1:443',
  '192.168.150.200:443',
  '100.64.0.1:443',
  'slack.com:80',
]) {
  assert.strictEqual(allows(dest, rules), false, `deny ${dest}`);
}

// Taking the temporary file away closes the internet and nothing else.
const strict = fs
  .readdirSync(MANIFEST_DIR)
  .filter((f) => /^networkpolicy-/.test(f) && f !== 'networkpolicy-external-https.yaml')
  .flatMap((f) => parseEgressRules(fs.readFileSync(path.join(MANIFEST_DIR, f), 'utf8')));
assert.strictEqual(allows('slack.com:443', strict), false);
assert.strictEqual(allows('nats.aura.svc.cluster.local:4222', strict), true);

// `- podSelector` after a namespaceSelector is OR: it would open the whole namespace.
const or = parseEgressRules(`
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: aura
        - podSelector:
            matchLabels:
              app: nats
      ports:
        - protocol: TCP
          port: 5432
`);
assert.strictEqual(allows('aura-pg-rw.aura.svc:5432', or), true);

console.log('evaluate-egress.selftest: PASS');
