'use strict';

/**
 * External addresses a source may reach (deploy/docs/egress-registration.md).
 * Cases: testdata/egress-hosts.cases.json.
 */

const MAX_HOSTS = 32;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const INTERNAL_RE = /(^|\.)(localhost|svc|local|internal)$/;

function fail(error, detail) {
  const err = new Error(error);
  err.status = 400;
  err.code = error;
  err.detail = detail;
  return err;
}

function isInternalIpv4([a, b]) {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** @returns {string} "host:port" */
function normalizeEgressHost(input) {
  const raw = String(input == null ? '' : input).trim().toLowerCase();
  const m = /^([a-z0-9.-]+?)\.?(?::(\d{1,5}))?$/.exec(raw);
  const port = m && m[2] !== undefined ? Number(m[2]) : 443;
  if (!m || port < 1 || port > 65535) throw fail('egress_host_invalid', String(input));
  const host = m[1];
  const labels = host.split('.');
  if (host.length > 253 || !labels.every((l) => LABEL_RE.test(l))) throw fail('egress_host_invalid', String(input));
  // A last label that is a number is an IP to the resolver: take only the plain a.b.c.d form.
  if (/^(\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1])) {
    const ip = labels.map(Number);
    if (labels.length !== 4 || !labels.every((l) => /^(0|[1-9]\d{0,2})$/.test(l)) || ip.some((n) => n > 255)) {
      throw fail('egress_host_invalid', String(input));
    }
    if (isInternalIpv4(ip)) throw fail('egress_host_internal', String(input));
  } else if (labels.length < 2 || INTERNAL_RE.test(host)) {
    throw fail('egress_host_internal', String(input));
  }
  return `${host}:${port}`;
}

/** @returns {string[]} normalized, unique, sorted */
function normalizeEgressHosts(list) {
  if (!Array.isArray(list)) throw fail('egress_hosts_invalid', 'egress_hosts must be an array');
  const out = [...new Set(list.map(normalizeEgressHost))].sort();
  if (out.length > MAX_HOSTS) throw fail('egress_hosts_invalid', `egress_hosts must have ≤ ${MAX_HOSTS} items`);
  return out;
}

/** The external address of a remote endpoint URL; null when it is in the cluster or not a TLS URL. */
function egressHostOfUrl(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  try {
    return normalizeEgressHost(u.host);
  } catch {
    return null;
  }
}

module.exports = { MAX_HOSTS, normalizeEgressHost, normalizeEgressHosts, egressHostOfUrl };
