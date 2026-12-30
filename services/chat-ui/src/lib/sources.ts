/** Catalog client for /v1/sources (agents · MCP). */
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';
import { normalizeVisibility, type Visibility } from './acl-filters';
import { isAgentIcon, normalizeAgentIcon } from './agent-icon';
import { hasStarter, starterToWire, type ChatStarter } from './chat-starter';

export type AgentSource = {
  id: string;
  name: string;
  version: string;
  status: string;
  kind: string;
  ephemeral?: boolean;
  config?: Record<string, unknown>;
  visibility?: Visibility;
  ownerPrincipalId?: string;
  goal?: string;
  /** User-facing name (`display_name`); unset → show `name`. */
  displayName?: string;
  /** Short blurb for CreateAgent tool cards (config.description · goal). */
  description?: string;
  catalog?: 'tenant' | 'platform';
  /** Row registration time (ISO) — gallery 등록순 · hero agent. */
  createdAt?: string;
  /** First registration among the versions this one replaced. */
  registeredAt?: string;
  /** Display icon stem (`config.icon`). */
  icon?: string;
  /** Ids of the versions this one replaced. */
  replaces?: string[];
  /** `version` of the replaced versions, retired ones included. */
  replacedVersions?: string[];
  /** Replaced versions that are still active. */
  replacedIds?: string[];
  runtime?: string;
  entrypoint?: string;
  /** Has inputs, secret refs or egress hosts (single-source read only). */
  hasBundleExtras?: boolean;
};

const hasEntries = (v: unknown) => Boolean(v && typeof v === 'object' && Object.keys(v).length);

export function mapAgentRow(r: Record<string, unknown>): AgentSource {
  const config =
    r.config && typeof r.config === 'object'
      ? (r.config as Record<string, unknown>)
      : {};
  const visRaw = config.visibility ?? r.visibility;
  const visibility = normalizeVisibility(visRaw);
  const owner =
    config.owner_principal_id ??
    config.ownerPrincipalId ??
    r.owner_principal_id ??
    r.ownerPrincipalId;
  const goal =
    typeof config.goal === 'string'
      ? config.goal
      : typeof r.goal === 'string'
        ? r.goal
        : undefined;
  const displayName = config.display_name ?? r.display_name;
  const descriptionRaw =
    (typeof config.description === 'string' && config.description) ||
    (typeof r.description === 'string' && r.description) ||
    goal ||
    undefined;
  const catalog =
    r.catalog === 'platform' || r.catalog === 'tenant'
      ? r.catalog
      : undefined;
  const icon = config.icon ?? r.icon;
  const replaces = config.replaces ?? r.replaces;
  return {
    id: String(r.id ?? `${r.name}@${r.version}`),
    name: String(r.name),
    version: String(r.version),
    status: String(r.status || 'active'),
    kind: String(r.kind || 'agent'),
    ephemeral: r.ephemeral === true,
    createdAt: typeof r.created_at === 'string' ? r.created_at : undefined,
    config,
    visibility,
    ownerPrincipalId:
      typeof owner === 'string' && owner ? owner : undefined,
    goal,
    displayName:
      typeof displayName === 'string' && displayName.trim()
        ? displayName.trim()
        : undefined,
    description: descriptionRaw || undefined,
    catalog,
    icon: isAgentIcon(icon) ? icon : undefined,
    replaces: Array.isArray(replaces) ? replaces.map(String) : undefined,
    runtime: typeof r.runtime === 'string' ? r.runtime : undefined,
    entrypoint: typeof r.entrypoint === 'string' ? r.entrypoint : undefined,
    hasBundleExtras: [r.inputs, r.secret_refs, r.egress_hosts].some(hasEntries) || undefined,
  };
}

/** Personal MCP = private/group grant; else admin/tenant/platform shared. */
export function isPersonalMcpTool(src: AgentSource): boolean {
  const vis = src.visibility;
  return vis === 'private' || vis === 'group';
}

export function mcpToolDescription(src: AgentSource): string {
  const text = (src.description || src.goal || '').trim();
  if (text) return text;
  return `${src.name} MCP 연동`;
}

export type ListAgentsOpts = {
  tenantId: string;
  principalId?: string;
  adminBearer?: string;
  sourcesBase?: string;
  fetchImpl?: typeof fetch;
  /** Include ephemeral=true rows (builder). Default gallery = false. */
  includeEphemeral?: boolean;
};

export function headers(opts: {
  tenantId: string;
  principalId?: string;
  adminBearer?: string;
}): Record<string, string> {
  return {
    'x-aura-tenant-id': opts.tenantId,
    ...(opts.principalId
      ? { 'x-aura-principal-id': opts.principalId }
      : {}),
    ...(opts.adminBearer ? { authorization: `Bearer ${opts.adminBearer}` } : {}),
  };
}

export function baseUrl(sourcesBase?: string): string {
  return (sourcesBase ?? '/v1').replace(/\/$/, '');
}

/** Active non-ephemeral agents by default. HTTP errors throw ApiError (not []). */
export async function listActiveAgents(
  opts: ListAgentsOpts,
): Promise<AgentSource[]> {
  const base = baseUrl(opts.sourcesBase);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const qs = opts.includeEphemeral ? '?ephemeral=true' : '';
  try {
    const res = await fetchImpl(`${base}/sources${qs}`, {
      headers: headers(opts),
    });
    if (!res.ok) throw await apiErrorFromHttp(res);
    const body = (await res.json()) as {
      sources?: Array<Record<string, unknown>>;
    };
    const rows = Array.isArray(body.sources) ? body.sources : [];
    const list = rows
      .filter(
        (r) =>
          r.kind === 'agent' &&
          r.status === 'active' &&
          typeof r.name === 'string' &&
          typeof r.version === 'string' &&
          (opts.includeEphemeral || r.ephemeral !== true),
      )
      .map((r) =>
        mapAgentRow({
          ...r,
          // list may already expose summarized visibility/owner fields
          visibility: r.visibility,
          owner_principal_id: r.owner_principal_id,
          goal: r.goal,
        }),
      );
    // The list also holds retired rows: a replacement keeps its predecessor's place in the gallery.
    return list.map((a) => {
      if (!a.replaces?.length) return a;
      const old = rows
        .filter((r) => a.replaces!.includes(String(r.id)))
        .map(mapAgentRow)
        .filter((o) => o.name === a.name && o.catalog === a.catalog && o.ownerPrincipalId === a.ownerPrincipalId);
      const times = [a, ...old]
        .map((o) => o.createdAt)
        .filter((t): t is string => Boolean(t) && Number.isFinite(Date.parse(t!)))
        .sort((x, y) => Date.parse(x) - Date.parse(y));
      return { ...a, registeredAt: times[0], replacedVersions: old.map((o) => o.version) };
    });
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
}

/** Active MCP sources for CreateAgent tool checkboxes (ACL-visible list). */
export async function listActiveMcpSources(
  opts: ListAgentsOpts,
): Promise<AgentSource[]> {
  const base = baseUrl(opts.sourcesBase);
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/sources?kind=mcp`, {
      headers: headers(opts),
    });
    if (!res.ok) throw await apiErrorFromHttp(res);
    const body = (await res.json()) as {
      sources?: Array<Record<string, unknown>>;
    };
    const rows = Array.isArray(body.sources) ? body.sources : [];
    return rows
      .filter(
        (r) =>
          r.kind === 'mcp' &&
          r.status === 'active' &&
          typeof r.name === 'string' &&
          typeof r.version === 'string',
      )
      .map(mapAgentRow);
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
}

/** Server-level MCP ref: agent-invoke expands it via tools/list at turn start. */
/** `overlay_id` = my `user_meta` overlay of that MCP version (resolve merges its items). */
export type McpToolRef = {
  server: string;
  version: string;
  overlay_id?: string;
  /** Tools that ask before running, on top of the tenant's policy (hitl-approval.md §3.5). */
  approval_required?: string[] | '*';
};

export type CreateAgentBody = {
  /** Lineage key (builder slug) — bundle-identity.md §2.1. */
  name: string;
  /** User-facing name → `config.display_name` (may repeat across users). */
  displayName?: string;
  icon?: string;
  /** → `config.chat_starter` */
  starter?: ChatStarter;
  version: string;
  systemPrompt?: string;
  goal?: string;
  temperature?: number;
  tools?: McpToolRef[];
  model?: string;
  reasoning?: string;
  ephemeral?: boolean;
  visibility?: Visibility;
  /** Config keys of a resumed draft that the form does not edit. */
  baseConfig?: Record<string, unknown>;
};

export async function createCreateAgentSource(
  opts: ListAgentsOpts & { body: CreateAgentBody },
): Promise<{ ok: true; source: AgentSource } | { ok: false; error: string }> {
  const b = opts.body;
  const config: Record<string, unknown> = { ...b.baseConfig };
  const promptParts = [b.goal, b.systemPrompt].filter(Boolean);
  if (promptParts.length) config.system_prompt = promptParts.join('\n\n');
  if (b.model) config.model = b.model;
  if (b.temperature != null) config.temperature = b.temperature;
  // Always persist the allowlist. Missing key makes invoke attach legacy mcp_tool.
  config.tools = Array.isArray(b.tools) ? b.tools : [];
  if (b.reasoning) config.reasoning = b.reasoning;
  if (b.visibility) config.visibility = b.visibility;
  if (b.goal) config.goal = b.goal;
  if (b.displayName?.trim()) config.display_name = b.displayName.trim();
  config.icon = normalizeAgentIcon(b.icon);
  if (hasStarter(b.starter)) config.chat_starter = starterToWire(b.starter);

  return postSource(opts, {
    kind: 'agent',
    name: b.name,
    version: b.version,
    entrypoint: 'aura:createAgent',
    runtime: 'nodejs',
    ephemeral: b.ephemeral !== false,
    config,
  });
}

/** New published version of `agent` with another icon; the server copies the rest. */
export function createReplacementSource(
  opts: ListAgentsOpts & { agent: AgentSource; version: string; icon: string },
) {
  return postSource(opts, {
    kind: 'agent',
    name: opts.agent.name,
    version: opts.version,
    entrypoint: 'aura:createAgent',
    runtime: opts.agent.runtime ?? 'nodejs',
    ephemeral: false,
    inherit_from: opts.agent.id,
    config: { icon: normalizeAgentIcon(opts.icon) },
  });
}

async function postSource(
  opts: ListAgentsOpts,
  payload: { config: Record<string, unknown> } & Record<string, unknown>,
): Promise<{ ok: true; source: AgentSource } | { ok: false; error: string }> {
  const base = baseUrl(opts.sourcesBase);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const { config } = payload;
  try {
    const res = await fetchImpl(`${base}/sources`, {
      method: 'POST',
      headers: {
        ...headers(opts),
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const body = (await res.json().catch(() => ({}))) as {
      source?: Record<string, unknown>;
      error?: string;
    };
    if (!res.ok || !body.source) {
      return { ok: false, error: body.error || `create_failed:${res.status}` };
    }
    const s = body.source;
    return {
      ok: true,
      source: {
        id: String(s.id),
        name: String(s.name),
        version: String(s.version),
        status: String(s.status || 'pending'),
        kind: 'agent',
        ephemeral: s.ephemeral === true,
        config: (s.config as Record<string, unknown>) || config,
      },
    };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export async function activateSource(
  opts: ListAgentsOpts & { sourceId: string },
): Promise<{ ok: boolean; error?: string }> {
  const base = baseUrl(opts.sourcesBase);
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/sources/${opts.sourceId}/activate`, {
      method: 'POST',
      headers: headers(opts),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error || `activate_failed:${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export async function publishSource(
  opts: ListAgentsOpts & { sourceId: string },
): Promise<{ ok: boolean; error?: string }> {
  const base = baseUrl(opts.sourcesBase);
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/sources/${opts.sourceId}/publish`, {
      method: 'POST',
      headers: headers(opts),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: body.error || `publish_failed:${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export async function getSource(
  opts: ListAgentsOpts & { sourceId: string },
): Promise<AgentSource | null> {
  const base = baseUrl(opts.sourcesBase);
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${base}/sources/${opts.sourceId}`, {
      headers: headers(opts),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { source?: Record<string, unknown> };
    const s = body.source;
    if (!s) return null;
    return mapAgentRow(s);
  } catch {
    return null;
  }
}
