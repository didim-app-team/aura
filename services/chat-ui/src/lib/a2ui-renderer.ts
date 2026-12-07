/**
 * A2UI catalog renderer — allowlist + updateDataModel + @path binding.
 */

export type A2uiComponent = {
  id: string;
  component: string;
  [key: string]: unknown;
};

export type A2uiMessage =
  | { createSurface?: { surfaceId?: string; components?: A2uiComponent[] } }
  | { updateComponents?: { surfaceId?: string; components?: A2uiComponent[] } }
  | {
      updateDataModel?: {
        surfaceId?: string;
        path?: string;
        value?: unknown;
        data?: Record<string, unknown>;
      };
    }
  | { deleteSurface?: { surfaceId?: string } }
  | { version?: string; createSurface?: unknown; [key: string]: unknown };

export const DEFAULT_A2UI_CATALOG = [
  'Text',
  'Button',
  'TextField',
  'Column',
  'Row',
  'Card',
  'Image',
  'Citation',
] as const;

export type A2uiCatalog = ReadonlySet<string> | readonly string[];

export type RenderedSurface = {
  surfaceId: string;
  components: A2uiComponent[];
  rejected: string[];
  dataModel: Record<string, unknown>;
};

function catalogSet(catalog: A2uiCatalog): Set<string> {
  return catalog instanceof Set ? catalog : new Set(catalog);
}

export function filterComponents(
  components: A2uiComponent[] | undefined,
  catalog: A2uiCatalog,
): { accepted: A2uiComponent[]; rejected: string[] } {
  const allow = catalogSet(catalog);
  const accepted: A2uiComponent[] = [];
  const rejected: string[] = [];
  for (const c of components || []) {
    const name = String(c.component || '');
    if (!name || !allow.has(name)) {
      rejected.push(name || '(missing)');
      continue;
    }
    accepted.push(c);
  }
  return { accepted, rejected };
}

/** Resolve `@path:/foo/bar` against data model; leave other values as-is. */
export function resolvePathBinding(
  value: unknown,
  dataModel: Record<string, unknown>,
): unknown {
  if (typeof value !== 'string') return value;
  const m = value.match(/^@path:?\/?(.*)$/);
  if (!m) return value;
  const parts = m[1].split('/').filter(Boolean);
  let cur: unknown = dataModel;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur;
}

export function bindComponentProps(
  component: A2uiComponent,
  dataModel: Record<string, unknown>,
): A2uiComponent {
  const out: A2uiComponent = { id: component.id, component: component.component };
  for (const [k, v] of Object.entries(component)) {
    if (k === 'id' || k === 'component') continue;
    out[k] = resolvePathBinding(v, dataModel);
  }
  return out;
}

function setPath(
  model: Record<string, unknown>,
  path: string | undefined,
  value: unknown,
): Record<string, unknown> {
  if (!path || path === '/' || path === '') {
    return typeof value === 'object' && value && !Array.isArray(value)
      ? { ...model, ...(value as Record<string, unknown>) }
      : { ...model, value };
  }
  const parts = path.replace(/^\//, '').split('/').filter(Boolean);
  const next = { ...model };
  let cur: Record<string, unknown> = next;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const p = parts[i];
    const child =
      cur[p] && typeof cur[p] === 'object' && !Array.isArray(cur[p])
        ? { ...(cur[p] as Record<string, unknown>) }
        : {};
    cur[p] = child;
    cur = child;
  }
  cur[parts[parts.length - 1]] = value;
  return next;
}

/** Apply a stream of A2UI messages into surfaces; catalog-outside components dropped. */
export function applyA2uiMessages(
  messages: A2uiMessage[],
  catalog: A2uiCatalog = DEFAULT_A2UI_CATALOG,
  prior: Map<string, RenderedSurface> = new Map(),
): Map<string, RenderedSurface> {
  const surfaces = new Map(prior);
  for (const msg of messages) {
    const row = msg as Record<string, unknown>;
    if (row.deleteSurface && typeof row.deleteSurface === 'object') {
      const id = String((row.deleteSurface as { surfaceId?: string }).surfaceId || '');
      if (id) surfaces.delete(id);
      continue;
    }
    if (row.createSurface && typeof row.createSurface === 'object') {
      const cs = row.createSurface as { surfaceId?: string; components?: A2uiComponent[] };
      const id = String(cs.surfaceId || 'default');
      const { accepted, rejected } = filterComponents(cs.components, catalog);
      const prev = surfaces.get(id);
      surfaces.set(id, {
        surfaceId: id,
        components: accepted,
        rejected,
        dataModel: prev?.dataModel || {},
      });
      continue;
    }
    if (row.updateComponents && typeof row.updateComponents === 'object') {
      const uc = row.updateComponents as { surfaceId?: string; components?: A2uiComponent[] };
      const id = String(uc.surfaceId || 'default');
      const prev =
        surfaces.get(id) ||
        ({ surfaceId: id, components: [], rejected: [], dataModel: {} } as RenderedSurface);
      const { accepted, rejected } = filterComponents(uc.components, catalog);
      const byId = new Map(prev.components.map((c) => [c.id, c]));
      for (const c of accepted) byId.set(c.id, c);
      surfaces.set(id, {
        surfaceId: id,
        components: [...byId.values()],
        rejected: [...prev.rejected, ...rejected],
        dataModel: prev.dataModel,
      });
      continue;
    }
    if (row.updateDataModel && typeof row.updateDataModel === 'object') {
      const ud = row.updateDataModel as {
        surfaceId?: string;
        path?: string;
        value?: unknown;
        data?: Record<string, unknown>;
      };
      const id = String(ud.surfaceId || 'default');
      const prev =
        surfaces.get(id) ||
        ({ surfaceId: id, components: [], rejected: [], dataModel: {} } as RenderedSurface);
      let dataModel = { ...prev.dataModel };
      if (ud.data && typeof ud.data === 'object') {
        dataModel = { ...dataModel, ...ud.data };
      }
      if (ud.path != null || ud.value !== undefined) {
        dataModel = setPath(dataModel, ud.path, ud.value);
      }
      surfaces.set(id, { ...prev, dataModel });
    }
  }
  return surfaces;
}

export function extractA2uiMessages(agUiCustomValue: unknown): A2uiMessage[] {
  if (Array.isArray(agUiCustomValue)) return agUiCustomValue as A2uiMessage[];
  if (agUiCustomValue && typeof agUiCustomValue === 'object') {
    const o = agUiCustomValue as Record<string, unknown>;
    // v1.0 agent_to_renderer wrapper
    if (o.agentToRenderer && typeof o.agentToRenderer === 'object') {
      return extractA2uiMessages(o.agentToRenderer);
    }
    if (o.messages && Array.isArray(o.messages)) return o.messages as A2uiMessage[];
    if (
      'createSurface' in o ||
      'updateComponents' in o ||
      'updateDataModel' in o ||
      'deleteSurface' in o
    ) {
      return [agUiCustomValue as A2uiMessage];
    }
  }
  return [];
}
