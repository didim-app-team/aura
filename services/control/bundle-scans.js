'use strict';

/**
 * Stores and serves bundle scan results (deploy/docs/bundle-static-scan.md).
 * One row per source version: the latest scan. Rows hold rule, file and line, never the text found.
 */

const crypto = require('crypto');
const { withTenantTx } = require('./tenant-tx');
const { RULES, RULES_VERSION } = require('./bundle-scan-rules');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NOT_FOUND = { status: 404, body: { error: 'source_not_found' } };

function json(v, fallback) {
  if (typeof v !== 'string') return v == null ? fallback : v;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

/** Custom images and platform entrypoints (aura:*) have no bundle to read. */
function isScannable(row) {
  return ['nodejs', 'python'].includes(row.runtime) && String(row.bundle_uri || '').startsWith('s3://');
}

function isRegistered(address, egressHosts) {
  // An address without a port ("connect(port, 'a.com')") matches any registered port of that host.
  return egressHosts.some((h) => h === address || h.split(':')[0] === address);
}

/** What people see: addresses registered for this version are not findings. */
function viewOf(scan, egressHosts, rules = RULES) {
  const hosts = json(egressHosts, []) || [];
  const findings = (json(scan.findings, []) || [])
    .filter((f) => rules[f.rule] && !(f.rule === 'unregistered_host' && isRegistered(f.detail, hosts)))
    .map((f) => ({ ...f, action: rules[f.rule].action }));
  const counts = {};
  for (const f of findings) counts[f.rule] = (counts[f.rule] || 0) + 1;
  return {
    status: scan.status,
    error: scan.error || null,
    files: scan.files,
    findings,
    skipped: json(scan.skipped, []) || [],
    counts,
    total: findings.length,
    outdated: scan.rules_version != null && Number(scan.rules_version) !== RULES_VERSION,
    scanned_at: scan.scanned_at || null,
  };
}

function summaryOf(view) {
  const { status, error, counts, total, outdated, scanned_at } = view;
  return { status, error, counts, total, outdated, scanned_at };
}

/**
 * Whether activation must be refused. Nothing is refused while every rule is 'warn'.
 * Once a rule is 'deny', a bundle that could not be scanned fully is refused too.
 */
function refusal(view, rules = RULES) {
  if (!Object.values(rules).some((r) => r.action === 'deny')) return null;
  const denied = [...new Set(view.findings.filter((f) => f.action === 'deny').map((f) => f.rule))];
  if (denied.length) return { status: 422, body: { error: 'bundle_scan_denied', rules: denied } };
  if (view.status !== 'done') {
    return { status: 422, body: { error: 'bundle_scan_incomplete', detail: view.error } };
  }
  return null;
}

async function loadTarget(client, tenantId, sourceId) {
  if (!UUID_RE.test(sourceId)) return null;
  return withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT id, kind, runtime, entrypoint, bundle_uri, checksum, status, egress_hosts
         FROM source_meta
        WHERE tenant_id = $1::uuid AND id = $2::uuid`,
      [tenantId, sourceId]
    );
    return (res.rows && res.rows[0]) || null;
  });
}

const FETCH_ERRORS = new Set(['object_store_unconfigured', 'bundle_uri_tenant_mismatch', 'bundle_missing']);

/** @returns {Promise<{ buf: Buffer|null, result: object }>} never rejects */
async function scanTarget({ objectStore, scan }, tenantId, row) {
  const failed = (error, buf = null) => ({
    buf,
    result: { status: 'failed', error, files: 0, findings: [], skipped: [] },
  });
  let buf;
  try {
    buf = await objectStore.getObject(row.bundle_uri, { tenantId });
  } catch (err) {
    return failed(FETCH_ERRORS.has(err && err.message) ? err.message : 'bundle_unreadable');
  }
  if (!buf) return failed('bundle_missing');
  if (`sha256:${crypto.createHash('sha256').update(buf).digest('hex')}` !== row.checksum) {
    return failed('checksum_mismatch', buf);
  }
  try {
    const result = await scan(buf, { kind: row.kind, runtime: row.runtime, entrypoint: row.entrypoint });
    return { buf, result };
  } catch {
    return failed('scan_error', buf);
  }
}

async function saveScan(client, tenantId, sourceId, result, audit = null) {
  return withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `INSERT INTO control_bundle_scans
         (source_meta_id, tenant_id, status, error, files, findings, skipped, rules_version, scanned_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::jsonb, $7::jsonb, $8, now())
       ON CONFLICT (source_meta_id) DO UPDATE SET
         status = EXCLUDED.status, error = EXCLUDED.error, files = EXCLUDED.files,
         findings = EXCLUDED.findings, skipped = EXCLUDED.skipped,
         rules_version = EXCLUDED.rules_version, scanned_at = EXCLUDED.scanned_at
       RETURNING scanned_at`,
      [
        sourceId,
        tenantId,
        result.status,
        result.error,
        result.files,
        JSON.stringify(result.findings),
        JSON.stringify(result.skipped),
        RULES_VERSION,
      ]
    );
    if (audit) await audit(c);
    return res.rows && res.rows[0] ? res.rows[0].scanned_at : null;
  });
}

/** Registration and activation must not fail because a result could not be stored. */
async function saveQuietly(client, tenantId, sourceId, result) {
  try {
    return await saveScan(client, tenantId, sourceId, result);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('bundle scan result not saved', sourceId, err && (err.code || err.name));
    return null;
  }
}

/** GET /v1/bundle-scans — latest result of every version of the tenant, counts only. */
async function listScans(client, tenantId) {
  const rows = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT b.source_meta_id::text AS source_id, b.status, b.error, b.files, b.findings, b.skipped,
              b.rules_version, b.scanned_at, s.egress_hosts
         FROM control_bundle_scans b
         JOIN source_meta s ON s.id = b.source_meta_id
        WHERE b.tenant_id = $1::uuid`,
      [tenantId]
    );
    return res.rows || [];
  });
  return {
    status: 200,
    body: { scans: rows.map((r) => ({ source_id: r.source_id, ...summaryOf(viewOf(r, r.egress_hosts)) })) },
  };
}

/** GET /v1/sources/{id}/scan */
async function getScan(client, tenantId, sourceId) {
  const row = await loadTarget(client, tenantId, sourceId);
  if (!row) return NOT_FOUND;
  const saved = await withTenantTx(client, tenantId, async (c) => {
    const res = await c.query(
      `SELECT status, error, files, findings, skipped, rules_version, scanned_at
         FROM control_bundle_scans WHERE tenant_id = $1::uuid AND source_meta_id = $2::uuid`,
      [tenantId, sourceId]
    );
    return res.rows && res.rows[0];
  });
  return {
    status: 200,
    body: { source_id: sourceId, scannable: isScannable(row), scan: saved ? viewOf(saved, row.egress_hosts) : null },
  };
}

/** POST /v1/sources/{id}/scan — any status, so bundles activated before the scan existed can be checked. */
async function postScan(deps, tenantId, sourceId, audit) {
  const row = await loadTarget(deps.client, tenantId, sourceId);
  if (!row) return NOT_FOUND;
  if (!isScannable(row)) return { status: 400, body: { error: 'bundle_not_scannable' } };
  const { result } = await scanTarget(deps, tenantId, row);
  // A full queue says nothing about the bundle: keep the earlier result.
  if (result.error === 'scan_busy') return { status: 503, body: { error: 'scan_busy' } };
  const view = viewOf(result, row.egress_hosts);
  view.scanned_at = await saveScan(deps.client, tenantId, sourceId, result, (c) => audit(c, auditDetail(view)));
  return { status: 200, body: { source_id: sourceId, scannable: true, scan: view } };
}

/** For control_audit: outcome and counts, no file names or addresses. */
function auditDetail(view) {
  return { scan: { status: view.status, error: view.error, counts: view.counts } };
}

module.exports = {
  isScannable,
  viewOf,
  summaryOf,
  refusal,
  loadTarget,
  scanTarget,
  saveQuietly,
  auditDetail,
  listScans,
  getScan,
  postScan,
};
