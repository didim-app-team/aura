'use strict';

/**
 * Offline simulator for the NetworkPolicies in deploy/k8s/sandbox-egress/ (ns `default`, every pod).
 * Answers "would a pod in `default` reach this destination?" without a cluster.
 * The live counterpart is deploy/scripts/smoke-sandbox-egress.sh.
 */

const fs = require('fs');
const net = require('net');
const path = require('path');

const MANIFEST_DIR = path.join(__dirname, '../../deploy/k8s/sandbox-egress');

/** `<service>.<ns>` → the pods behind it. `ports` maps service port → pod port: policies see the pod's. */
const SERVICES = Object.freeze({
  'nats.aura': { labels: { app: 'nats' }, ports: { 4222: 4222, 8222: 8222 } },
  'aura-llm-gateway.aura': { labels: { 'app.kubernetes.io/name': 'aura-llm-gateway' }, ports: { 8080: 8080 } },
  'aura-control-resolve.aura': { labels: { 'app.kubernetes.io/name': 'aura-control-resolve' }, ports: { 8080: 8080 } },
  'aura-egress-proxy.aura': { labels: { 'app.kubernetes.io/name': 'aura-egress-proxy' }, ports: { 3128: 3128 } },
  'rustfs.aura': { labels: { app: 'aura-content', 'app.kubernetes.io/name': 'rustfs' }, ports: { 9000: 9000 } },
  'aura-control-admin.aura': { labels: { 'app.kubernetes.io/name': 'aura-control-admin' }, ports: { 8080: 8080 } },
  'aura-gateway.aura': { labels: { 'app.kubernetes.io/name': 'aura-gateway' }, ports: { 8080: 8080 } },
  'aura-pg-pooler.aura': { labels: { 'cnpg.io/poolerName': 'aura-pg-pooler' }, ports: { 5432: 5432 } },
  'aura-openbao.aura': { labels: { 'app.kubernetes.io/name': 'aura-openbao' }, ports: { 8200: 8200 } },
  'aura-pg-rw.aura': { labels: { 'cnpg.io/cluster': 'aura-pg' }, ports: { 5432: 5432 } },
  'storagesvc.fission': { labels: { svc: 'storagesvc' }, ports: { 80: 8000 } },
  'router-internal.fission': { labels: { svc: 'router' }, ports: { 8889: 8889 } },
  'kube-dns.kube-system': { labels: { 'k8s-app': 'kube-dns' }, ports: { 53: 53 } },
  'didimrag-engine.didimrag': { labels: { app: 'didimrag-engine' }, ports: { 48082: 48082 } },
  'didimrag-db.didimrag': { labels: { app: 'didimrag-db' }, ports: { 5432: 5432 } },
  'sql-mcp.sql-mcp': { labels: { 'app.kubernetes.io/name': 'sql-mcp' }, ports: { 8080: 8080 } },
});

/** Reads only the YAML shape these manifests use: one key per line, block style. */
function parseEgressRules(text) {
  const rules = [];
  let rule = null;
  let peer = null;
  let selector = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trimEnd();
    const t = line.trim();
    if (!t) continue;
    if (t === '---') {
      rule = null;
      continue;
    }
    if (t === '- to:') {
      rule = { peers: [], ports: [] };
      rules.push(rule);
      peer = null;
      continue;
    }
    if (!rule) continue;
    // A dash starts a new peer; selectors without one are ANDed into the current peer.
    const start = t.match(/^(- )?(namespaceSelector|podSelector|ipBlock):$/);
    if (start) {
      if (start[1]) {
        peer = { ns: null, pod: null, cidr: null, except: [] };
        rule.peers.push(peer);
      }
      selector = start[2];
      if (selector === 'namespaceSelector') peer.ns = {};
      if (selector === 'podSelector') peer.pod = {};
      continue;
    }
    if (t === 'ports:') {
      selector = 'ports';
      continue;
    }
    if (t === 'matchLabels:' || t === 'except:') continue;
    const kv = t.match(/^(?:- )?([^\s:]+): "?([^"]+)"?$/);
    if (selector === 'ports') {
      if (kv && kv[1] === 'protocol') rule.ports.push({ protocol: kv[2] });
      else if (kv && kv[1] === 'port') rule.ports[rule.ports.length - 1].port = Number(kv[2]);
      else throw new Error(`cannot read policy line: ${t}`);
    } else if (selector === 'ipBlock') {
      if (kv && kv[1] === 'cidr') peer.cidr = kv[2];
      else if (/^- [\d.]+\/\d+$/.test(t)) peer.except.push(t.slice(2));
      else throw new Error(`cannot read policy line: ${t}`);
    } else if (kv && peer) {
      peer[selector === 'podSelector' ? 'pod' : 'ns'][kv[1]] = kv[2];
    } else {
      throw new Error(`cannot read policy line: ${t}`);
    }
  }
  return rules;
}

function loadEgressRules(dir = MANIFEST_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => /^networkpolicy-.*\.yaml$/.test(f))
    .sort()
    .flatMap((f) => parseEgressRules(fs.readFileSync(path.join(dir, f), 'utf8')));
}

function inCidr(ip, cidr) {
  const [base, bits] = cidr.split('/');
  const n = (a) => a.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
  const size = 2 ** (32 - Number(bits));
  return Math.floor(n(ip) / size) === Math.floor(n(base) / size);
}

function matches(want, have) {
  return Object.entries(want).every(([k, v]) => have[k] === v);
}

function peerMatches(peer, target) {
  if (peer.cidr) {
    return Boolean(target.ip) && inCidr(target.ip, peer.cidr) && !peer.except.some((c) => inCidr(target.ip, c));
  }
  if (target.ip) return false;
  const ns = { 'kubernetes.io/metadata.name': target.namespace };
  // No namespaceSelector = the policy's own namespace.
  const nsOk = peer.ns ? matches(peer.ns, ns) : target.namespace === 'default';
  return nsOk && (!peer.pod || matches(peer.pod, target.labels));
}

/** `host:port` → pod labels or an address. Any name outside the cluster stands for a public address. */
function resolveTarget(destination) {
  const [host, p] = destination.split(':');
  const port = Number(p);
  if (net.isIPv4(host)) return { ip: host, port };
  const key = host.replace(/\.svc(\.cluster\.local)?$/, '');
  if (SERVICES[key]) {
    const s = SERVICES[key];
    return { namespace: key.split('.')[1], labels: s.labels, port: s.ports[port] || port };
  }
  if (/\.svc(\.cluster\.local)?$/.test(host)) throw new Error(`unknown service: ${host}`);
  return { ip: '93.184.215.14', port };
}

function allows(destination, rules = loadEgressRules()) {
  const target = resolveTarget(destination);
  return rules.some((r) => r.ports.some((p) => p.port === target.port) && r.peers.some((p) => peerMatches(p, target)));
}

module.exports = { MANIFEST_DIR, parseEgressRules, loadEgressRules, allows };
