import type { InputItem } from './bundle-inputs';
import { formatValue, type ConfigEntry } from './config-entries';
import type { SourceDetail } from './source-prefill';

/** Read-only Sources detail (deploy/docs/admin-ui.md «UX (Sprint B)»). */

export type SourceDetailBody = SourceDetail & {
  checksum?: string | null;
  created_at?: string | null;
};

export type SourceListRow = {
  id: string;
  kind: string;
  name: string;
  display_name?: string;
  version: string;
  runtime: string;
  status: string;
  checksum?: string;
  created_at?: string;
  catalog?: string;
};

export type DetailField = ConfigEntry;

export type InputDetail = {
  name: string;
  fields: DetailField[];
  /** Secret items only: the reference name, or null when unset. */
  secretRef?: string | null;
};

export type SourceDetailView = {
  info: DetailField[];
  config: DetailField[];
  inputs: InputDetail[];
  egressHosts: string[];
};

const NONE = '-';

function field(key: string, value: string | null | undefined): DetailField {
  return { key, value: value || NONE };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function text(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** Platform catalog rows belong to another tenant, so GET /v1/sources/{id} is 404. */
export function isPlatformRow(row: SourceListRow): boolean {
  return row.catalog === 'platform';
}

function infoHead(s: SourceListRow | SourceDetailBody, displayName: string): DetailField[] {
  return [
    field('kind', s.kind),
    field('name', s.name),
    ...(displayName ? [field('display_name', displayName)] : []),
    field('version', s.version),
    field('runtime', s.runtime),
    field('status', s.status),
  ];
}

/** Basic info available without the single-source response. */
export function listRowInfo(row: SourceListRow): DetailField[] {
  return [
    ...infoHead(row, text(row.display_name)),
    field('id', row.id),
    ...(row.checksum ? [field('checksum', row.checksum)] : []),
    field('created_at', row.created_at),
  ];
}

function inputDetail(item: InputItem, secret: boolean, ref: unknown): InputDetail {
  const fields = [
    field('label', item.label),
    field('description', item.description),
    field('type', item.type),
    field('required', String(!!item.required)),
    field('secret', String(secret)),
    field('user_editable', String(!!item.user_editable)),
  ];
  if (Array.isArray(item.options) && item.options.length) {
    fields.push(field('options', item.options.join(', ')));
  }
  const rules = isRecord(item.validate)
    ? Object.entries(item.validate).filter(([, v]) => v != null && v !== '')
    : [];
  if (rules.length) {
    fields.push(field('validate', rules.map(([k, v]) => `${k}=${formatValue(v)}`).join(', ')));
  }
  if (!secret) return { name: item.name, fields };
  const name = text(ref);
  return { name: item.name, fields, secretRef: name.startsWith('k8s:secret/') ? name : null };
}

/** GET /v1/sources/{id} → display sections. Secret inputs never carry a config value. */
export function sourceDetailView(source: SourceDetailBody, row?: SourceListRow): SourceDetailView {
  const config = isRecord(source.config) ? source.config : {};
  const refs: Record<string, unknown> = isRecord(source.secret_refs) ? source.secret_refs : {};
  const items = Array.isArray(source.inputs) ? source.inputs : [];
  const secretKeys = new Set([
    ...items.filter((it) => it.secret).map((it) => it.name),
    ...Object.keys(refs),
  ]);

  const displayName = secretKeys.has('display_name')
    ? ''
    : text(config.display_name) || text(row?.display_name);
  const target =
    source.function || (source.runtime === 'custom' && !source.entrypoint)
      ? field('function', source.function)
      : field('entrypoint', source.entrypoint);

  return {
    info: [
      ...infoHead(source, displayName),
      target,
      field('id', source.id),
      field('checksum', source.checksum),
      field('created_at', source.created_at),
    ],
    config: Object.entries(config)
      .filter(([key]) => !secretKeys.has(key))
      .map(([key, value]) => ({ key, value: value === '' ? '""' : formatValue(value) })),
    inputs: items.map((it) =>
      inputDetail(it, secretKeys.has(it.name), Object.hasOwn(refs, it.name) ? refs[it.name] : undefined)
    ),
    egressHosts: Array.isArray(source.egress_hosts) ? source.egress_hosts : [],
  };
}
