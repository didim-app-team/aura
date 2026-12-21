/**
 * Chat personal secrets + MCP input bindings (bundle-inputs-user-secrets.md §5.1 · §6.2–6.4).
 * Secret values are write-only: no call returns them.
 */
import { apiErrorFromHttp, apiErrorFromNetwork } from './api-error';

type Opts = {
  tenantId: string;
  principalId: string;
  adminBearer?: string;
  base?: string;
  fetchImpl?: typeof fetch;
};

export type MySecret = {
  /** Overlay tenant: in-use secrets are never force-released. */
  overlay_mode?: boolean;
  id: string;
  name: string;
  description?: string | null;
  updated_at?: string;
  /** `via_name`: the agent the value is set through (overlay tenant), if any. */
  used_by: { source_meta_id?: string; kind: string; source_name: string; input_name: string; via_name?: string | null }[];
};

export type InputType = 'string' | 'number' | 'boolean' | 'select' | 'url' | 'multiline';

export type InputBinding = { user_secret_id: string } | { value: unknown };

export type EditableInput = {
  name: string;
  label?: string;
  description?: string;
  help_url?: string;
  placeholder?: string;
  type: InputType;
  options?: string[];
  secret?: boolean;
  required?: boolean;
  validate?: { pattern?: string; min?: number; max?: number; max_length?: number };
  admin_value_set: boolean;
  admin_value?: unknown;
  binding: InputBinding | null;
};

export type MissingInput = {
  server: string;
  version?: string;
  /** MCP version id the agent pins — the binding key. */
  source_id?: string;
  /** The agent the value must be set through (overlay tenant). */
  agent_source_id?: string;
  input: string;
  label: string;
};

function headers(opts: Opts, json = false): Record<string, string> {
  return {
    'x-aura-tenant-id': opts.tenantId,
    'x-aura-principal-id': opts.principalId,
    ...(opts.adminBearer ? { authorization: `Bearer ${opts.adminBearer}` } : {}),
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

function root(base?: string): string {
  return (base ?? '/v1').replace(/\/$/, '');
}

async function call<T>(opts: Opts, method: string, path: string, body?: unknown): Promise<T> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${root(opts.base)}${path}`, {
      method,
      headers: headers(opts, body !== undefined),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw apiErrorFromNetwork(err);
  }
  if (!res.ok) throw await apiErrorFromHttp(res);
  return (await res.json()) as T;
}

export async function listMySecrets(opts: Opts): Promise<MySecret[]> {
  const body = await call<{ items?: MySecret[] }>(opts, 'GET', '/me/secrets');
  return body.items ?? [];
}

export async function createMySecret(
  opts: Opts & { name: string; value: string; description?: string },
): Promise<MySecret> {
  const body = await call<{ secret: MySecret }>(opts, 'POST', '/me/secrets', {
    name: opts.name,
    value: opts.value,
    ...(opts.description ? { description: opts.description } : {}),
  });
  return body.secret;
}

export async function updateMySecret(
  opts: Opts & { id: string; name?: string; value?: string; description?: string },
): Promise<MySecret> {
  const patch: Record<string, string> = {};
  if (opts.name !== undefined) patch.name = opts.name;
  if (opts.value !== undefined && opts.value !== '') patch.value = opts.value;
  if (opts.description !== undefined) patch.description = opts.description;
  const body = await call<{ secret: MySecret }>(
    opts,
    'PUT',
    `/me/secrets/${encodeURIComponent(opts.id)}`,
    patch,
  );
  return body.secret;
}

/** 409 secret_in_use unless force — the caller confirms first, then passes force. */
export async function deleteMySecret(opts: Opts & { id: string; force?: boolean }): Promise<void> {
  await call(
    opts,
    'DELETE',
    `/me/secrets/${encodeURIComponent(opts.id)}${opts.force ? '?force=true' : ''}`,
  );
}

function inputsPath(sourceId: string, agentId?: string): string {
  return `/me/inputs/${encodeURIComponent(sourceId)}${agentId ? `?agent=${encodeURIComponent(agentId)}` : ''}`;
}

/**
 * Bindings are per bundle version (`source_meta.id`) — no carry-over between versions.
 * Overlay tenant: `agentId` = the agent version I use the MCP through; the values belong to
 * the delegated principal P(me, agent) (deploy/docs/overlay.md §4).
 */
export async function getMyInputs(opts: Opts & { sourceId: string; agentId?: string; onMode?: (enabled:boolean) => void }): Promise<EditableInput[]> {
  const body = await call<{ items?: EditableInput[]; overlay_mode?: boolean }>(
    opts,
    'GET',
    inputsPath(opts.sourceId, opts.agentId),
  );
  opts.onMode?.(!!body.overlay_mode);
  return body.items ?? [];
}

export async function putMyInputs(
  opts: Opts & { sourceId: string; agentId?: string; bindings: Record<string, InputBinding | null> },
): Promise<EditableInput[]> {
  const body = await call<{ items?: EditableInput[] }>(
    opts,
    'PUT',
    inputsPath(opts.sourceId, opts.agentId),
    { bindings: opts.bindings },
  );
  return body.items ?? [];
}

/** Re-run for each acquired Agent version. Each PUT is idempotent on retry. */
export async function flushInputDrafts(
  opts: Opts,
  agentId: string,
  selected: string[],
  drafts: Record<string, Record<string, InputBinding | null>>,
) {
  for (const sourceId of new Set(selected)) {
    const bindings = drafts[sourceId];
    if (bindings) await putMyInputs({ ...opts, sourceId, agentId, bindings });
  }
}

/** Distinct "name · input" labels of a secret's uses (one line per name, not per version). */
export function secretUseLabels(used: MySecret['used_by']): string[] {
  return [...new Set(used.map((u) => `${u.source_name} · ${u.input_name}${u.via_name ? ` (${u.via_name})` : ''}`))];
}

export async function checkMyInputs(
  opts: Opts & { agent: string; version?: string },
): Promise<MissingInput[]> {
  const q = new URLSearchParams({ agent: opts.agent });
  if (opts.version) q.set('version', opts.version);
  const body = await call<{ missing?: MissingInput[] }>(opts, 'GET', `/me/inputs/check?${q}`);
  return body.missing ?? [];
}

export type InputStatus = 'mine' | 'admin' | 'needed' | 'empty';

/** Badge for one editable item: my value > admin value > needed (required) > empty. */
export function inputStatus(item: EditableInput): InputStatus {
  if (item.binding) return 'mine';
  if (item.admin_value_set) return 'admin';
  return item.required ? 'needed' : 'empty';
}

/** Typed value from a text box, or an error string. */
export function parseInputText(
  item: EditableInput,
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const v = item.validate ?? {};
  if (item.type === 'number') {
    const n = Number(text);
    if (text.trim() === '' || !Number.isFinite(n)) return { ok: false, error: '숫자를 입력하세요' };
    if (v.min != null && n < v.min) return { ok: false, error: `${v.min} 이상이어야 해요` };
    if (v.max != null && n > v.max) return { ok: false, error: `${v.max} 이하여야 해요` };
    return { ok: true, value: n };
  }
  if (item.type === 'boolean') return { ok: true, value: text === 'true' };
  if (item.type === 'select') {
    return (item.options ?? []).includes(text)
      ? { ok: true, value: text }
      : { ok: false, error: '선택지 중에서 고르세요' };
  }
  if (item.type === 'url') {
    try {
      const u = new URL(text);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    } catch {
      return { ok: false, error: 'http(s) 주소를 입력하세요' };
    }
  }
  if (v.max_length != null && text.length > v.max_length) {
    return { ok: false, error: `${v.max_length}자 이하여야 해요` };
  }
  if (v.pattern != null && !new RegExp(v.pattern).test(text)) {
    return { ok: false, error: '형식이 맞지 않아요' };
  }
  return { ok: true, value: text };
}

const TOOL_ERROR_TEXT: Record<string, string> = {
  inputs_required: '이 도구에 필요한 값이 비어 있어요',
  secrets_personal_unresolved: '등록한 개인 시크릿을 찾을 수 없어요 — 시크릿 관리에서 다시 연결하세요',
  secrets_unresolved: '관리자 시크릿을 찾을 수 없어요 — 관리자에게 문의하세요',
};

/**
 * Human text for an mcp-invoke input error (tool result `error` + `inputs`), or null.
 * Item names are shown as-is (labels live with the MCP, not the run).
 */
export function inputErrorText(error: unknown, inputs?: unknown): string | null {
  if (typeof error !== 'string' || !TOOL_ERROR_TEXT[error]) return null;
  const names = Array.isArray(inputs) ? inputs.filter((x) => typeof x === 'string') : [];
  return names.length ? `${TOOL_ERROR_TEXT[error]}: ${names.join(', ')}` : TOOL_ERROR_TEXT[error];
}

/** Tool result (object or JSON text) → input error text, or null. */
export function inputErrorFromResult(result: unknown): string | null {
  let r: unknown = result;
  if (typeof r === 'string') {
    const t = r.trim();
    if (!t.startsWith('{')) return null;
    try {
      r = JSON.parse(t);
    } catch {
      return null;
    }
  }
  if (!r || typeof r !== 'object') return null;
  const o = r as { error?: unknown; inputs?: unknown };
  return inputErrorText(o.error, o.inputs);
}
