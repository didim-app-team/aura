/** Editing a published agent — deploy/docs/chat-self-service.md «게시 후 수정 · 이력 · 복원». */
import { normalizeAgentIcon, type AgentIcon } from './agent-icon';
import { normalizeStarter, starterToWire, type ChatStarter } from './chat-starter';
import { baseUrl, headers, mapAgentRow, type AgentSource, type ListAgentsOpts } from './sources';

export type AgentContent = {
  displayName: string;
  goal: string;
  instructions: string;
  icon: AgentIcon;
  /** Absent when the server does not offer it. */
  starter?: ChatStarter;
};
export type AgentDraft = AgentContent & { id: string; savedAt: string; expiresAt: string };
export type AgentRevision = AgentContent & {
  id: string;
  version: string;
  revision: number;
  deployedAt: string;
  current: boolean;
  changed: string[];
  restoredFrom: string | null;
};
export type EditableVersions = { editable: true; shared: boolean; draftTtlDays: number; draft: AgentDraft | null; history: AgentRevision[] };
export type AgentVersions = EditableVersions | { editable: false; reason: string };
export type AgentChange =
  | { action: 'save' | 'deploy'; content: AgentContent }
  | { action: 'discard' }
  | { action: 'restore'; restoreFrom: string };

type Wire = {
  id: string;
  version: string;
  revision: number;
  deployed_at: string;
  saved_at: string;
  expires_at: string;
  current?: boolean;
  changed?: string[];
  restored_from?: string | null;
  display_name?: string;
  goal?: string;
  instructions?: string;
  icon?: string;
  chat_starter?: unknown;
};
type WireVersions = { editable?: boolean; reason?: string; shared?: boolean; draft_ttl_days?: number; draft?: Wire | null; history?: Wire[] };

const trimmed = (c: AgentContent): AgentContent => ({
  displayName: c.displayName.trim(),
  goal: c.goal.trim(),
  instructions: c.instructions.trim(),
  icon: c.icon,
  ...(c.starter ? { starter: normalizeStarter(c.starter) } : {}),
});

/** Same rule as creating an agent. */
export function isAgentContentValid(c: AgentContent): boolean {
  return Boolean(c.displayName.trim() && c.goal.trim() && c.instructions.trim());
}

export function sameAgentContent(a: AgentContent, b: AgentContent): boolean {
  return JSON.stringify(trimmed(a)) === JSON.stringify(trimmed(b));
}

const contentOf = (w: Wire): AgentContent => ({
  displayName: String(w.display_name ?? ''),
  goal: String(w.goal ?? ''),
  instructions: String(w.instructions ?? ''),
  icon: normalizeAgentIcon(w.icon),
  ...(w.chat_starter != null ? { starter: normalizeStarter(w.chat_starter) } : {}),
});

/** null = unknown (request failed or the server does not offer it). */
export async function loadAgentVersions(opts: ListAgentsOpts & { sourceId: string }): Promise<AgentVersions | null> {
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${baseUrl(opts.sourcesBase)}/sources/${opts.sourceId}?include=versions`, {
      headers: headers(opts),
    });
    if (!res.ok) return null;
    const v = ((await res.json()) as { versions?: WireVersions }).versions;
    if (!v) return null;
    if (v.editable !== true) return { editable: false, reason: String(v.reason ?? '') };
    return {
      editable: true,
      shared: v.shared === true,
      draftTtlDays: Number(v.draft_ttl_days) || 7,
      draft: v.draft ? { ...contentOf(v.draft), id: v.draft.id, savedAt: v.draft.saved_at, expiresAt: v.draft.expires_at } : null,
      history: (v.history ?? []).map((h) => ({
        ...contentOf(h),
        id: h.id,
        version: h.version,
        revision: h.revision,
        deployedAt: h.deployed_at,
        current: h.current === true,
        changed: h.changed ?? [],
        restoredFrom: h.restored_from ?? null,
      })),
    };
  } catch {
    return null;
  }
}

function changeBody(c: AgentChange): Record<string, unknown> {
  if (c.action === 'discard') return { action: c.action };
  if (c.action === 'restore') return { action: c.action, restore_from: c.restoreFrom };
  const t = trimmed(c.content);
  return { action: c.action, display_name: t.displayName, goal: t.goal, instructions: t.instructions, icon: t.icon, ...(t.starter ? { chat_starter: starterToWire(t.starter) } : {}) };
}

/** `agent` in the result is the replacing version after `deploy` and `restore`. */
export async function changeAgent(
  opts: ListAgentsOpts & { agent: AgentSource; change: AgentChange },
): Promise<{ ok: true; agent: AgentSource } | { ok: false; error: string }> {
  const { agent, change } = opts;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${baseUrl(opts.sourcesBase)}/sources`, {
      method: 'POST',
      headers: { ...headers(opts), 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'agent',
        name: agent.name,
        entrypoint: 'aura:createAgent',
        runtime: agent.runtime ?? 'nodejs',
        inherit_from: agent.id,
        inherit_change: changeBody(change),
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { source?: Record<string, unknown>; error?: string };
    if (!res.ok || !body.source) return { ok: false, error: body.error || `change_failed:${res.status}` };
    return { ok: true, agent: { ...agent, ...mapAgentRow(body.source), catalog: agent.catalog, replacedIds: [] } };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export const revisionLabel = (r: AgentRevision) => `v${r.revision}`;

const FIELD_LABELS: Record<string, string> = { display_name: '이름', goal: '목표', instructions: '지시사항', icon: '아이콘', chat_starter: '시작 화면' };

export function changeSummary(r: AgentRevision, history: AgentRevision[]): string {
  if (r.revision === 1) return '처음 배포';
  const from = history.find((h) => h.id === r.restoredFrom);
  const changed = r.changed.length ? `${r.changed.map((k) => FIELD_LABELS[k] ?? k).join(', ')} 변경` : '변경된 항목 없음';
  return from ? `${revisionLabel(from)}에서 복원 · ${changed}` : changed;
}

export function impactNotice(shared: boolean): string {
  return (
    '기존 대화에도 다음 메시지부터 적용되고, 지난 답변은 그대로 남아요. 이전 대화 내용과 기억이 답변에 영향을 줄 수 있어요.' +
    (shared ? ' 공유된 에이전트라 다른 사용자에게도 적용돼요.' : '')
  );
}

const LOCKED: Record<string, string> = {
  not_owner: '에이전트 소유자만 수정할 수 있어요.',
  no_owner: '소유자가 없는 에이전트라 관리자만 수정할 수 있어요.',
  not_published: '배포된 에이전트만 여기서 수정할 수 있어요.',
  superseded: '더 새로운 버전이 배포되었어요. 새로고침한 뒤 다시 열어 주세요.',
  unsupported_kind: '코드 번들이나 외부 연결 에이전트는 관리자만 수정할 수 있어요.',
  admin_settings: '관리자 설정이 있는 에이전트라 여기서 수정할 수 없어요.',
  global: '전체 공개 카탈로그 에이전트는 관리자만 수정할 수 있어요.',
};

export function lockedReason(reason: string): string {
  return LOCKED[reason] ?? '에이전트 버전 정보를 불러오지 못해 지금은 수정할 수 없어요.';
}

export function isStaleEditError(error: string): boolean {
  return error === 'inherit_superseded' || error === 'inherit_not_published';
}

export function editErrorMessage(error: string): string {
  if (isStaleEditError(error)) return '다른 곳에서 에이전트가 먼저 변경되어 최신 상태를 불러왔어요. 확인한 뒤 다시 시도해 주세요.';
  if (error === 'inherit_unsupported') return LOCKED.admin_settings;
  if (error === 'forbidden') return LOCKED.not_owner;
  if (error === 'chat_starter_invalid') return '시작 문구나 추천 질문의 길이와 개수를 확인해 주세요.';
  if (error === 'restore_invalid') return '이 버전으로는 복원할 수 없어요.';
  return '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.';
}
