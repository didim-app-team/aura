import {
  groupFindings,
  ruleHelp,
  ruleTitle,
  scanLabel,
  scanReason,
  type ScanResult,
  type ScanSummary,
  type ScanTone,
} from '@/lib/bundle-scan';
import { cn } from '@/lib/utils';

const TONE: Record<ScanTone, string> = {
  none: 'text-neutral-500',
  ok: 'text-green-700',
  warn: 'text-amber-700',
  unknown: 'text-red-700',
};

export function ScanLabel({ scan }: { scan: ScanSummary | null | undefined }) {
  const { text, tone } = scanLabel(scan);
  return <span className={cn('whitespace-nowrap', TONE[tone])}>{text}</span>;
}

export function ScanResultView({ scan }: { scan: ScanResult | null }) {
  if (!scan) return <p className="text-sm text-neutral-600">This version has not been scanned yet.</p>;
  return (
    <div className="space-y-4 text-sm" data-testid="scan-result">
      <p>
        <ScanLabel scan={scan} />
        {scan.error ? <span className="text-red-700">: {scanReason(scan.error)}</span> : null}
        <span className="block text-xs text-neutral-500">
          {scan.scanned_at ? `Scanned ${new Date(scan.scanned_at).toLocaleString()}` : null}
          {scan.outdated ? ' · with older rules, scan again' : null}
        </span>
      </p>
      {groupFindings(scan.findings).map(({ rule, items }) => (
        <section key={rule}>
          <h3 className="font-medium">
            {ruleTitle(rule)} ({items.length})
          </h3>
          <p className="text-xs text-neutral-500">{ruleHelp(rule)}</p>
          <ul className="mt-1 space-y-1">
            {items.map((f) => (
              <li key={`${f.file}:${f.line}:${f.detail}`} className="break-all font-mono text-xs">
                {f.file}:{f.line}
                {f.detail ? <span className="text-neutral-500"> {f.detail}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {scan.skipped.length ? (
        <section>
          <h3 className="font-medium">Not scanned ({scan.skipped.length})</h3>
          <ul className="mt-1 space-y-1">
            {scan.skipped.map((s) => (
              <li key={s.file} className="break-all font-mono text-xs">
                {s.file} <span className="text-neutral-500">{scanReason(s.reason)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p className="text-xs text-neutral-500">
        Warnings do not block activation. The scan reads code without running it, so a clean result does not prove a
        bundle is safe.
      </p>
    </div>
  );
}
