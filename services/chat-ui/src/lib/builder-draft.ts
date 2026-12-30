/** Builder close guard and draft resume — deploy/docs/chat-ui.md «빌더 종료와 초안 이어쓰기». */
import { agentIcon, isAgentIcon, type AgentIcon } from './agent-icon';
import { agentDisplayName } from './agent-name';
import { isValidStarter } from './chat-starter';
import {
  buildToolRefs,
  createAgentFormFingerprint,
  formFromAgentConfig,
  mcpToolKey,
  type AgentFormValues,
  type CreateAgentFormSlice,
} from './create-agent-form';
import { retireOwnedAgent } from './self-service';
import { getSource, type AgentSource, type ListAgentsOpts, type McpToolRef } from './sources';

type McpOption = { id: string; name: string; version: string };

/** Overlay ids the panels reported, by `name@version`. `passive` = only loaded for a saved tool. */
export type OverlayReports = Record<string, { id: string; passive: boolean }>;

const refKey = (r: McpToolRef) => mcpToolKey({ name: r.server, version: r.version });
const findRef = (refs: McpToolRef[], key: string) => refs.find((r) => refKey(r) === key);

export function applyOverlayReport(
  reports: OverlayReports,
  saved: McpToolRef[],
  key: string,
  id: string | null,
  byUser: boolean,
): OverlayReports {
  if (!id) return reports;
  const stored = findRef(saved, key);
  const prev = reports[key];
  if (!byUser && stored && (stored.overlay_id || prev)) return reports;
  return { ...reports, [key]: { id, passive: !byUser && Boolean(stored) } };
}

/** Form slice without tools no longer selected or overlays merely loaded for saved tools. */
export function draftSlice(
  form: CreateAgentFormSlice,
  reports: OverlayReports,
  saved: McpToolRef[],
): CreateAgentFormSlice {
  const overlays: Record<string, string> = {};
  const approvals: Record<string, string[]> = {};
  for (const key of form.tools) {
    const r = reports[key];
    const id = r && !r.passive ? r.id : findRef(saved, key)?.overlay_id;
    if (id) overlays[key] = id;
    const names = form.approvals?.[key];
    if (names) approvals[key] = names;
  }
  return { ...form, overlays, approvals };
}

export function draftFingerprint(
  form: CreateAgentFormSlice,
  reports: OverlayReports,
  saved: McpToolRef[],
): string {
  return createAgentFormFingerprint(draftSlice(form, reports, saved));
}

/** Selected saved refs whose MCP version is not in the list. */
export function unlistedToolRefs(
  options: McpOption[],
  selection: string[],
  saved: McpToolRef[],
): McpToolRef[] {
  const listed = new Set(options.map(mcpToolKey));
  return saved.filter((r) => selection.includes(refKey(r)) && !listed.has(refKey(r)));
}

/** `buildToolRefs` plus what the saved draft pinned: its overlays and versions missing from the list. */
export function draftToolRefs(
  options: McpOption[],
  selection: string[],
  reports: OverlayReports,
  approvals: Record<string, string[]>,
  saved: McpToolRef[],
): McpToolRef[] {
  const byId: Record<string, string> = {};
  for (const o of options) {
    const key = mcpToolKey(o);
    const id = reports[key]?.id ?? findRef(saved, key)?.overlay_id;
    if (id) byId[o.id] = id;
  }
  return [
    ...buildToolRefs(options, selection, byId, approvals),
    ...unlistedToolRefs(options, selection, saved),
  ];
}

type SaveInput = { appliedFp: string | null; formFp: string };
export type BuilderSaveState = 'unsaved' | 'saving' | 'saved' | 'changed';
export type BuilderCloseAction =
  | 'blocked'
  | 'close'
  | 'confirm-unsaved'
  | 'confirm-changes'
  | 'confirm-saved';

export function builderSaveState(s: SaveInput & { saving: boolean }): BuilderSaveState {
  if (s.saving) return 'saving';
  if (s.appliedFp == null) return 'unsaved';
  return s.formFp === s.appliedFp ? 'saved' : 'changed';
}

const EMPTY_FP = draftFingerprint(
  { goal: '', instructions: '', temperature: 1, tools: [], visibility: 'private' },
  {},
  [],
);

export function builderCloseAction(
  s: SaveInput & { blocked: boolean; name: string },
): BuilderCloseAction {
  if (s.blocked) return 'blocked';
  if (s.appliedFp == null) {
    return !s.name.trim() && s.formFp === EMPTY_FP ? 'close' : 'confirm-unsaved';
  }
  return s.formFp === s.appliedFp ? 'confirm-saved' : 'confirm-changes';
}

const REF_KEYS = ['server', 'version', 'overlay_id', 'approval_required'];
const filled = (v: unknown) => typeof v === 'string' && v !== '';
const optional = (v: unknown, type: string) => v == null || typeof v === type;

function isBuilderRef(t: unknown): t is McpToolRef {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
  const r = t as Record<string, unknown>;
  const a = r.approval_required;
  return (
    Object.keys(r).every((k) => REF_KEYS.includes(k)) &&
    filled(r.server) &&
    filled(r.version) &&
    optional(r.overlay_id, 'string') &&
    (a == null ||
      a === '*' ||
      typeof a === 'boolean' ||
      (Array.isArray(a) && a.every((n) => typeof n === 'string')))
  );
}

function isOwnDraft(a: AgentSource, principalId: string): boolean {
  return a.ephemeral === true && Boolean(principalId) && a.ownerPrincipalId === principalId;
}

/** Whether the builder can carry this draft (full detail) to a new version without loss. */
export function canResumeDraft(a: AgentSource, principalId: string): boolean {
  if (!isOwnDraft(a, principalId) || a.kind !== 'agent' || a.status !== 'active') return false;
  if (a.entrypoint !== 'aura:createAgent' || (a.runtime ?? 'nodejs') !== 'nodejs') return false;
  if (a.hasBundleExtras || a.visibility === 'global') return false;
  const c = a.config ?? {};
  if (!['goal', 'system_prompt', 'display_name'].every((k) => optional(c[k], 'string'))) return false;
  if (!optional(c.temperature, 'number')) return false;
  if (c.icon != null && !isAgentIcon(c.icon)) return false;
  if (!isValidStarter(c.chat_starter)) return false;
  if (c.tools == null) return true;
  return (
    Array.isArray(c.tools) &&
    c.tools.every(isBuilderRef) &&
    new Set(c.tools.map(refKey)).size === c.tools.length
  );
}

export type DraftSelection =
  | { kind: 'chat' }
  | { kind: 'resume'; draft: AgentSource }
  | { kind: 'error' };

/** Gallery card → builder or chat. The list has no entrypoint, so my drafts need the detail. */
export async function resolveDraftSelection(
  opts: ListAgentsOpts & { principalId: string; agent: AgentSource },
): Promise<DraftSelection> {
  if (!isOwnDraft(opts.agent, opts.principalId)) return { kind: 'chat' };
  const draft = await getSource({ ...opts, sourceId: opts.agent.id });
  if (!draft) return { kind: 'error' };
  return canResumeDraft(draft, opts.principalId) ? { kind: 'resume', draft } : { kind: 'chat' };
}

const FORM_KEYS = ['goal', 'system_prompt', 'temperature', 'tools', 'visibility', 'display_name', 'icon', 'chat_starter', 'replaces'];

export function restoreDraft(draft: AgentSource): {
  name: string;
  icon: AgentIcon;
  form: AgentFormValues;
  refs: McpToolRef[];
  baseConfig: Record<string, unknown>;
  fingerprint: string;
} {
  const config = draft.config ?? {};
  const icon = agentIcon(draft);
  const form = {
    ...formFromAgentConfig({ ...config, visibility: draft.visibility ?? config.visibility }),
    icon,
  };
  const refs = Array.isArray(config.tools) ? (config.tools as McpToolRef[]) : [];
  return {
    name: agentDisplayName(draft),
    icon,
    form,
    refs,
    baseConfig: Object.fromEntries(Object.entries(config).filter(([k]) => !FORM_KEYS.includes(k))),
    fingerprint: draftFingerprint(form, {}, refs),
  };
}

/** Best effort: drop the version a new save replaced, unless it was published meanwhile. */
export async function retireSupersededDraft(
  opts: ListAgentsOpts & { principalId: string; sourceId: string },
): Promise<boolean> {
  const prev = await getSource(opts);
  if (!prev?.ephemeral || prev.status !== 'active') return false;
  const res = await retireOwnedAgent({ ...opts, reason: 'draft_superseded' });
  return res.ok;
}
