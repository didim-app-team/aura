import { defaultEntrypoint } from './entrypoint-presets';

export type SourceDetail = {
  id: string;
  kind: string;
  name: string;
  version: string;
  runtime: string;
  entrypoint?: string | null;
  function?: string | null;
  config?: Record<string, unknown> | null;
  inputs?: import('./bundle-inputs').InputItem[] | null;
  secret_refs?: Record<string, string> | null;
  egress_hosts?: string[] | null;
  status?: string;
};

export type PrefillForm = {
  kind: 'agent' | 'mcp';
  name: string;
  version: string;
  entrypoint: string;
  function: string;
  runtime: 'nodejs' | 'python' | 'custom';
  checksum: string;
  bundle_uri: string;
};

/** Bump patch for x.y.z; otherwise append -next. */
export function suggestNextVersion(version: string): string {
  const v = (version || '').trim();
  if (!v) return '1.0.0';
  const patch = v.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (patch) {
    return `${patch[1]}.${patch[2]}.${Number(patch[3]) + 1}`;
  }
  const minor = v.match(/^(\d+)\.(\d+)$/);
  if (minor) {
    return `${minor[1]}.${Number(minor[2]) + 1}.0`;
  }
  if (/-next$/.test(v)) return `${v}2`;
  return `${v}-next`;
}

function asRuntime(raw: string): PrefillForm['runtime'] {
  if (raw === 'python' || raw === 'custom') return raw;
  return 'nodejs';
}

function asKind(raw: string): PrefillForm['kind'] {
  return raw === 'mcp' ? 'mcp' : 'agent';
}

/** Map GET /v1/sources/{id} → Bundles form defaults (no prior zip reuse). */
export function prefillFromSource(source: SourceDetail): {
  form: PrefillForm;
  config: Record<string, unknown>;
  banner: string;
} {
  const runtime = asRuntime(source.runtime);
  const kind = asKind(source.kind);
  const form: PrefillForm = {
    kind,
    name: source.name || '',
    version: suggestNextVersion(source.version),
    entrypoint:
      runtime === 'custom'
        ? ''
        : source.entrypoint || defaultEntrypoint(kind),
    function:
      runtime === 'custom'
        ? source.function ||
          (kind === 'mcp' ? 'aura-mcp-invoke-' : 'aura-agent-invoke-')
        : '',
    runtime,
    checksum: '',
    bundle_uri: '',
  };
  const config =
    source.config && typeof source.config === 'object' && !Array.isArray(source.config)
      ? { ...source.config }
      : {};
  const banner = `Based on ${source.kind} / ${source.name} / ${source.version}${
    runtime === 'custom' ? ' · set function if needed' : ' · upload a new bundle'
  }`;
  return { form, config, banner };
}
