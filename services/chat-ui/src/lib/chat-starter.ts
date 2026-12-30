/** Intro and suggested questions of a new conversation — deploy/docs/chat-ui.md «새 대화 시작 화면». */
import { agentDisplayName } from './agent-name';
import type { AgentSource } from './sources';

/** Same shape as `config.chat_starter`; empty parts mean "use the default". */
export type ChatStarter = { intro: string; questions: string[] };

// Same limits as control `parseChatStarter`.
export const INTRO_MAX = 300;
export const QUESTIONS_MAX = 4;
export const QUESTION_MAX = 100;
export const EMPTY_STARTER: ChatStarter = { intro: '', questions: [] };

const BAD_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Cut to `max` UTF-16 units without splitting a surrogate pair. */
function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max).replace(/[\ud800-\udbff]$/, '');
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? cut(v.replace(BAD_TEXT, '').trim(), max).trim() : '');

export function normalizeStarter(raw: unknown): ChatStarter {
  const r = (raw && typeof raw === 'object' ? raw : {}) as { intro?: unknown; questions?: unknown };
  const list = Array.isArray(r.questions) ? r.questions : [];
  return {
    intro: clean(r.intro, INTRO_MAX),
    questions: list.map((q) => clean(q, QUESTION_MAX)).filter(Boolean).slice(0, QUESTIONS_MAX),
  };
}

export const hasStarter = (s: ChatStarter | undefined) => {
  const n = normalizeStarter(s);
  return Boolean(n.intro || n.questions.length);
};

/** Wire value without empty parts; {} = none. */
export function starterToWire(s: ChatStarter | undefined): Partial<ChatStarter> {
  const { intro, questions } = normalizeStarter(s);
  return { ...(intro ? { intro } : {}), ...(questions.length ? { questions } : {}) };
}

/** Whether the builder can carry a stored value without loss. */
export function isValidStarter(raw: unknown): boolean {
  if (raw == null) return true;
  if (typeof raw !== 'object' || Array.isArray(raw)) return false;
  const r = raw as { intro?: unknown; questions?: unknown };
  const ok = (v: unknown, max: number) => typeof v === 'string' && v.replace(BAD_TEXT, '') === v && v.trim().length <= max;
  return (
    (r.intro == null || ok(r.intro, INTRO_MAX)) &&
    (r.questions == null ||
      (Array.isArray(r.questions) && r.questions.length <= QUESTIONS_MAX && r.questions.every((q) => ok(q, QUESTION_MAX))))
  );
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const short = (s: string, max: number) => (s.length > max ? `${cut(s, max - 1).trimEnd()}…` : s);

/** Rule-based text. Name and goal are its only inputs. */
export function defaultStarter(name: string, goal: string): ChatStarter {
  const n = short(flat(name), 40);
  const g = flat(goal).replace(/[.。]+$/, '').trim();
  const who = !n ? '에이전트' : /(에이전트|agent)$/i.test(n) ? n : `${n} 에이전트`;
  const lines = [`안녕하세요! ${who}입니다.`];
  if (g) lines.push(`제가 맡은 일은 「${short(g, 120)}」입니다.`);
  lines.push('아래에서 질문을 고르거나 직접 입력해 보세요.');
  const t = `「${short(g, 40)}」`;
  return {
    intro: lines.join('\n'),
    questions: g
      ? [`${t} 관련해서 무엇부터 시작하면 좋을까요?`, `${t}에 대해 핵심만 정리해 주세요.`, `${t} 관련해서 제가 알려 드려야 할 정보는 무엇인가요?`]
      : ['어떤 일을 도와줄 수 있나요?', '어떻게 질문하면 가장 도움이 될까요?'],
  };
}

export function chatStarter(name: string, goal: string, own?: ChatStarter): ChatStarter {
  const o = normalizeStarter(own);
  const d = defaultStarter(name, goal);
  return { intro: o.intro || d.intro, questions: o.questions.length ? o.questions : d.questions };
}

/** Owner text written for `baseGoal` while the goal is now another. */
export function isStarterStale(own: ChatStarter, baseGoal: string, goal: string): boolean {
  return hasStarter(own) && Boolean(baseGoal.trim()) && baseGoal.trim() !== goal.trim();
}

export const isBuiltInAgent = (a: AgentSource) => a.entrypoint === 'aura:createAgent' && a.runtime !== 'custom';

/** `freshSessionId` = the session opened as a new conversation; null after opening History. */
export function showsStarter(s: { freshSessionId: string | null; sessionId: string; hasAgent: boolean; messageCount: number }): boolean {
  return s.hasAgent && s.messageCount === 0 && s.freshSessionId === s.sessionId;
}

export const emptyChatHint = (hasAgent: boolean) =>
  hasAgent ? '메시지를 입력해 대화를 이어가세요.' : '갤러리에서 에이전트를 선택하세요.';

export const summaryRestoreText = (summary: string, turns: string[]) =>
  `이전 대화 요약: ${summary}${turns.length ? `\n\n${turns.join('\n')}` : ''}\n\n(요약 기반 이어가기)`;

/** `version` = the one a message would be sent to; `opened` covers a list that failed to load. */
export function starterTarget(agents: AgentSource[], name: string, version: string, opened: AgentSource | null): AgentSource | null {
  const hit = (a: AgentSource) => a.name === name && a.version === version;
  return agents.find(hit) ?? (opened && hit(opened) ? opened : null);
}

/** `detail` null = it could not be read. */
export type StarterDetail = { id: string; detail: AgentSource | null };

export async function loadStarterDetail(id: string, read: () => Promise<AgentSource | null>): Promise<StarterDetail> {
  return { id, detail: await read().catch(() => null) };
}

/** null while the detail of `target` is on its way. */
export function starterFor(target: AgentSource, loaded: StarterDetail | null): ChatStarter | null {
  if (!loaded || loaded.id !== target.id) return null;
  const d = loaded.detail;
  if (!d) return defaultStarter(agentDisplayName(target), '');
  const c = d.config ?? {};
  return chatStarter(
    agentDisplayName({ ...d, displayName: d.displayName ?? target.displayName }),
    typeof c.goal === 'string' ? c.goal : '',
    isBuiltInAgent(d) ? normalizeStarter(c.chat_starter) : undefined,
  );
}
