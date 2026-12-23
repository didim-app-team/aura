/** Bundle scan results as people read them (contract: deploy/docs/bundle-static-scan.md). */

export type ScanFinding = {
  rule: string;
  file: string;
  line: number;
  detail: string | null;
  action?: string;
};

export type ScanSummary = {
  status: string;
  error: string | null;
  counts: Record<string, number>;
  total: number;
  outdated: boolean;
  scanned_at: string | null;
};

export type ScanResult = ScanSummary & {
  files: number;
  findings: ScanFinding[];
  skipped: { file: string; reason: string }[];
};

const RULES: Record<string, { title: string; help: string }> = {
  command_exec: { title: 'Runs commands', help: 'Starts another program from the bundle.' },
  dynamic_code: { title: 'Runs generated code', help: 'eval and similar: the code that runs cannot be read here.' },
  secret_file_access: { title: 'Reads secret files', help: 'Use bundle inputs instead of the mounted files.' },
  hardcoded_secret: {
    title: 'Key written in code',
    help: 'The value is not shown or stored here. Replace the key at its provider, then use a bundle input.',
  },
  package_not_allowed: { title: 'Package not on the allowed list', help: 'The runtime does not guarantee it, so loading it may fail.' },
  unregistered_host: { title: 'Address not registered', help: 'Add it under Addresses if the bundle needs it. Unregistered addresses are refused.' },
  obfuscated: { title: 'Hard to read', help: 'The scan cannot tell what this part does.' },
};

const REASONS: Record<string, string> = {
  bundle_missing: 'the bundle file is missing',
  bundle_unreadable: 'the bundle file could not be read',
  bundle_too_large: 'the bundle is too large',
  bundle_zip_too_large: 'the bundle is too large when unpacked',
  bundle_zip_too_many_files: 'the bundle has too many files',
  bundle_zip_corrupt: 'the zip is damaged',
  bundle_entry_missing: 'the entrypoint file is not in the bundle',
  checksum_mismatch: 'the stored file differs from what was registered',
  object_store_unconfigured: 'the object store is not configured',
  scan_timeout: 'the scan took too long',
  scan_out_of_memory: 'the scan needed too much memory',
  scan_busy: 'too many scans are running, try again',
  files_not_scanned: 'some files could not be read',
  too_many_findings: 'too many findings, only the first of each kind are listed',
  parse_failed: 'not valid code',
  file_too_large: 'file too large',
  too_many_tokens: 'file too large',
  not_text: 'not a text file',
};

export function ruleTitle(rule: string): string {
  return RULES[rule]?.title || rule;
}

export function ruleHelp(rule: string): string {
  return RULES[rule]?.help || '';
}

export function scanReason(code: string | null | undefined): string {
  return code ? REASONS[code] || code : '';
}

export type ScanTone = 'none' | 'ok' | 'warn' | 'unknown';

/** A scan that did not finish is never shown as a pass. */
export function scanLabel(scan: ScanSummary | null | undefined): { text: string; tone: ScanTone } {
  if (!scan) return { text: 'Not scanned', tone: 'none' };
  if (scan.status === 'failed') return { text: 'Could not scan', tone: 'unknown' };
  const warnings = `${scan.total} warning${scan.total === 1 ? '' : 's'}`;
  if (scan.status !== 'done') {
    return { text: scan.total ? `${warnings}, partly scanned` : 'Partly scanned', tone: 'unknown' };
  }
  return scan.total ? { text: warnings, tone: 'warn' } : { text: 'No warnings', tone: 'ok' };
}

/** Findings grouped by rule, in the order the rules are listed above. */
export function groupFindings(findings: ScanFinding[]): { rule: string; items: ScanFinding[] }[] {
  const order = [...new Set([...Object.keys(RULES), ...findings.map((f) => f.rule)])];
  return order
    .map((rule) => ({ rule, items: findings.filter((f) => f.rule === rule) }))
    .filter((g) => g.items.length > 0);
}

/** Bundles have files to scan; custom images do not. Platform entrypoints answer bundle_not_scannable. */
export function scanTargets<T extends { id: string; runtime: string; status: string; catalog?: string }>(
  sources: T[]
): T[] {
  return sources.filter((s) => s.status === 'active' && s.runtime !== 'custom' && s.catalog !== 'platform');
}
