import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatStarterEditor, ChatStarterView } from '@/components/ChatStarter';
import { MessageThread } from '@/components/MessageThread';
import { changeAgent, changeSummary, loadAgentVersions, sameAgentContent, type AgentContent } from './agent-edit';
import { activeAgentVersion } from './agent-version';
import { builderCloseAction, builderSaveState, canResumeDraft, draftFingerprint, restoreDraft } from './builder-draft';
import {
  EMPTY_STARTER,
  INTRO_MAX,
  QUESTION_MAX,
  chatStarter,
  defaultStarter,
  emptyChatHint,
  isStarterStale,
  loadStarterDetail,
  normalizeStarter,
  showsStarter,
  starterFor,
  starterTarget,
  summaryRestoreText,
} from './chat-starter';
import { buildInvokeMessages } from './conversation-history';
import { createCreateAgentSource, mapAgentRow, type AgentSource } from './sources';

const row = (id: string, config: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): AgentSource =>
  mapAgentRow({ id, name: 'bot', version: id, kind: 'agent', status: 'active', entrypoint: 'aura:createAgent', runtime: 'nodejs', config, ...extra });
const listed = (id: string, extra: Record<string, unknown> = {}) =>
  mapAgentRow({ id, name: 'bot', version: id, kind: 'agent', status: 'active', ...extra });
const custom = { intro: '반가워요', questions: ['첫 질문'] };
const shown = (a: AgentSource) => starterFor(a, { id: a.id, detail: a });
const fallback = ['어떤 일을 도와줄 수 있나요?', '어떻게 질문하면 가장 도움이 될까요?'];

function server(status: number, body: unknown) {
  const bodies: Record<string, any>[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    return Response.json(body, { status });
  }) as typeof fetch;
  return { bodies, opts: { tenantId: 't', principalId: 'me', fetchImpl } };
}

function buttons(node: ReactNode): ReactElement<{ type: string; onClick: () => void; children: ReactNode }>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  if (typeof node.type === 'function') return buttons((node.type as (p: unknown) => ReactNode)(node.props));
  return node.type === 'button' ? [node as never] : buttons(node.props.children);
}

describe('default starter', () => {
  it('builds an intro and three questions from name and goal', () => {
    const s = defaultStarter('AI Appliance 시장조사', '국내외 시장 동향 조사와 경쟁사 제품 비교.');
    expect(s.intro).toBe('안녕하세요! AI Appliance 시장조사 에이전트입니다.\n제가 맡은 일은 「국내외 시장 동향 조사와 경쟁사 제품 비교」입니다.\n아래에서 질문을 고르거나 직접 입력해 보세요.');
    expect(s.questions).toEqual([
      '「국내외 시장 동향 조사와 경쟁사 제품 비교」 관련해서 무엇부터 시작하면 좋을까요?',
      '「국내외 시장 동향 조사와 경쟁사 제품 비교」에 대해 핵심만 정리해 주세요.',
      '「국내외 시장 동향 조사와 경쟁사 제품 비교」 관련해서 제가 알려 드려야 할 정보는 무엇인가요?',
    ]);
  });

  it('does not repeat the word agent', () => {
    expect(defaultStarter('조사 에이전트', '').intro.startsWith('안녕하세요! 조사 에이전트입니다.')).toBe(true);
    expect(defaultStarter('Sales Agent', '').intro.startsWith('안녕하세요! Sales Agent입니다.')).toBe(true);
  });

  it('falls back to the name without a goal', () => {
    expect(defaultStarter('도우미', '  \n ')).toEqual({
      intro: '안녕하세요! 도우미 에이전트입니다.\n아래에서 질문을 고르거나 직접 입력해 보세요.',
      questions: fallback,
    });
    expect(defaultStarter('', '').intro).toContain('안녕하세요! 에이전트입니다.');
  });

  it('shortens long values within the limits', () => {
    const s = defaultStarter('가'.repeat(500), '😀'.repeat(500));
    expect(s.intro).toContain(`${'가'.repeat(39)}…`);
    expect(s.intro.length).toBeLessThanOrEqual(INTRO_MAX);
    for (const q of s.questions) {
      expect(q.length).toBeLessThanOrEqual(QUESTION_MAX);
      expect(q).toContain('…');
      expect(encodeURIComponent(q)).toBeTruthy();
    }
  });

  it('ignores instructions and icon', () => {
    const base = { display_name: '봇', goal: '조사' };
    const a = shown(row('1', { ...base, icon: 'chart', system_prompt: '조사\n\n- 비밀 규칙' }));
    expect(a).toEqual(shown(row('1', { ...base, icon: 'news', system_prompt: '다른 지시' })));
    expect(JSON.stringify(a)).not.toContain('비밀');
    expect(shown(row('1', { display_name: '봇', system_prompt: '비밀 규칙' }))).toEqual(defaultStarter('봇', ''));
  });
});

describe('owner text', () => {
  it('wins per part', () => {
    expect(chatStarter('봇', '조사', custom)).toEqual(custom);
    expect(chatStarter('봇', '조사', { intro: ' ', questions: ['q'] })).toEqual({ intro: defaultStarter('봇', '조사').intro, questions: ['q'] });
    expect(chatStarter('봇', '조사', { intro: 'hi', questions: [''] }).questions).toHaveLength(3);
  });

  it('normalizes and drops what the server refuses', () => {
    expect(normalizeStarter({ intro: ' a\u0000b ', questions: [' c ', '', 3] })).toEqual({ intro: 'ab', questions: ['c'] });
    expect(normalizeStarter('x')).toEqual(EMPTY_STARTER);
  });

  it('applies to built-in agents only', () => {
    const config = { goal: '조사', chat_starter: custom };
    expect(shown(row('1', config))).toEqual(custom);
    for (const extra of [{ entrypoint: 'main:run' }, { entrypoint: 'aura:a2a' }, { runtime: 'custom' }]) {
      expect(shown(row('1', config, extra))).toEqual(defaultStarter('bot', '조사'));
    }
  });

  it('is stale only when written for another goal', () => {
    expect(isStarterStale(custom, 'a', 'b')).toBe(true);
    expect(isStarterStale(custom, 'a', ' a ')).toBe(false);
    expect(isStarterStale(custom, '', 'b')).toBe(false);
    expect(isStarterStale(EMPTY_STARTER, 'a', 'b')).toBe(false);
  });
});

describe('which starter is shown', () => {
  const fresh = { freshSessionId: 's1', sessionId: 's1', hasAgent: true, messageCount: 0 };

  it('only in a new, empty conversation', () => {
    expect(showsStarter(fresh)).toBe(true);
    expect(showsStarter({ ...fresh, messageCount: 1 })).toBe(false);
    expect(showsStarter({ ...fresh, hasAgent: false })).toBe(false);
    // Opened from History, or started from the gallery hero.
    expect(showsStarter({ ...fresh, freshSessionId: null })).toBe(false);
    expect(showsStarter({ ...fresh, sessionId: 's2' })).toBe(false);
  });

  it('keeps the summary wording for restored conversations only', () => {
    expect(emptyChatHint(true)).not.toContain('요약');
    expect(emptyChatHint(false)).toContain('갤러리');
    expect(summaryRestoreText('요약', ['턴'])).toBe('이전 대화 요약: 요약\n\n턴\n\n(요약 기반 이어가기)');
  });

  it('follows the version a message would go to', () => {
    const list = [{ ...listed('2', { replaces: ['1'] }), replacedVersions: ['1'] }];
    expect(starterTarget(list, 'bot', activeAgentVersion(list, 'bot', '1'), listed('1'))?.id).toBe('2');
    expect(starterTarget([], 'bot', '1', listed('1'))?.id).toBe('1');
    expect(starterTarget([], 'other', '1', listed('1'))).toBeNull();
  });

  it('never shows the detail of another agent or version', async () => {
    const a = row('1', { chat_starter: custom });
    const loaded = await loadStarterDetail('1', async () => a);
    expect(loaded).toEqual({ id: '1', detail: a });
    expect(starterFor(listed('1'), loaded)).toEqual(custom);
    expect(starterFor(listed('2'), loaded)).toBeNull();
    expect(starterFor(listed('1'), null)).toBeNull();
  });

  it('uses the name only when the detail cannot be read', async () => {
    const target = listed('1', { display_name: '공용', goal: '목록의 목표' });
    const loaded = await loadStarterDetail('1', async () => null);
    expect(starterFor(target, loaded)).toEqual(defaultStarter('공용', ''));
    expect(starterFor(target, await loadStarterDetail('1', () => Promise.reject(new Error('x'))))).toEqual(defaultStarter('공용', ''));
  });
});

describe('starter view', () => {
  const view = (onPick: (q: string) => void, starter = custom) => createElement(ChatStarterView, { starter, onPick });

  it('hands the picked question over from a native button', () => {
    const pick = vi.fn();
    const [b] = buttons(ChatStarterView({ starter: custom, onPick: pick }));
    expect(b.props.type).toBe('button');
    b.props.onClick();
    expect(pick.mock.calls).toEqual([['첫 질문']]);
  });

  it('renders plain text', () => {
    const html = renderToStaticMarkup(view(() => {}, { intro: '<img src=x onerror=alert(1)> **b**', questions: ['<script>x</script>'] }));
    expect(html).toContain('&lt;img');
    expect(html).toContain('**b**');
    expect(html).not.toMatch(/<img src="?x|<script/);
  });

  it('gives way to the first message and stays out of the history sent', () => {
    const empty = renderToStaticMarkup(createElement(MessageThread, { messages: [], busy: false, emptyContent: view(() => {}) }));
    expect(empty).toContain('반가워요');
    const messages = [{ id: 'm', role: 'user' as const, content: [{ type: 'text' as const, text: '안녕' }] }];
    expect(renderToStaticMarkup(createElement(MessageThread, { messages, busy: false, emptyContent: view(() => {}) }))).not.toContain('반가워요');
    expect(buildInvokeMessages([], '안녕')).toEqual([{ role: 'user', content: '안녕' }]);
  });

  it('previews in the editor', () => {
    const html = renderToStaticMarkup(createElement(ChatStarterEditor, { name: '봇', goal: '새 목표', baseGoal: '옛 목표', value: custom, onChange: () => {} }));
    expect(html).toContain('미리보기');
    expect(html).toContain(`maxLength="${INTRO_MAX}"`);
    expect(html).toContain('기본값으로 되돌리기');
    const locked = renderToStaticMarkup(createElement(ChatStarterEditor, { name: '봇', goal: 'g', baseGoal: 'g', value: custom, disabled: true, onChange: () => {} }));
    expect(locked).toContain('disabled');
  });
});

describe('builder draft', () => {
  const empty = { goal: '', instructions: '', temperature: 1, tools: [], visibility: 'private' };
  const fp = (starter?: typeof custom) => draftFingerprint({ ...empty, starter }, {}, []);
  const draft = row('d', { goal: 'g', system_prompt: 'g\n\ni', tools: [], owner_principal_id: 'me', chat_starter: custom }, { ephemeral: true });

  it('counts as a change and guards closing', () => {
    expect(fp({ intro: ' ', questions: [''] })).toBe(fp());
    expect(builderCloseAction({ blocked: false, name: '', appliedFp: null, formFp: fp(custom) })).toBe('confirm-unsaved');
    expect(builderSaveState({ saving: false, appliedFp: fp(), formFp: fp(custom) })).toBe('changed');
  });

  it('resumes and can be cleared', async () => {
    expect(canResumeDraft(draft, 'me')).toBe(true);
    expect(canResumeDraft({ ...draft, config: { ...draft.config, chat_starter: 'x' } }, 'me')).toBe(false);
    const d = restoreDraft(draft);
    expect(d.form.starter).toEqual(custom);
    expect(d.fingerprint).toBe(draftFingerprint({ ...d.form, starter: custom }, {}, []));
    const s = server(201, { source: { id: 'n', name: 'bot', version: '2' } });
    await createCreateAgentSource({ ...s.opts, body: { name: 'bot', version: '2', baseConfig: d.baseConfig, starter: custom } });
    await createCreateAgentSource({ ...s.opts, body: { name: 'bot', version: '3', baseConfig: d.baseConfig, starter: EMPTY_STARTER } });
    expect(s.bodies[0].config.chat_starter).toEqual(custom);
    expect(s.bodies[1].config).not.toHaveProperty('chat_starter');
  });
});

describe('editing after publishing', () => {
  const wire = { display_name: '봇', goal: 'g', instructions: 'i', icon: 'chart' };
  const content: AgentContent = { displayName: '봇', goal: 'g', instructions: 'i', icon: 'chart', starter: custom };

  it('reads drafts and history', async () => {
    const s = server(200, { versions: { editable: true, draft: { id: 'd', ...wire, chat_starter: custom }, history: [{ id: '1', revision: 2, changed: ['chat_starter'], ...wire, chat_starter: EMPTY_STARTER }] } });
    const v = await loadAgentVersions({ ...s.opts, sourceId: '1' });
    if (!v?.editable) throw new Error('not editable');
    expect(v.draft?.starter).toEqual(custom);
    expect(v.history[0].starter).toEqual(EMPTY_STARTER);
    expect(changeSummary(v.history[0], v.history)).toBe('시작 화면 변경');
  });

  it('sends the text, also when cleared', async () => {
    expect(sameAgentContent(content, { ...content, starter: { intro: ' 반가워요 ', questions: ['첫 질문', ''] } })).toBe(true);
    expect(sameAgentContent(content, { ...content, starter: EMPTY_STARTER })).toBe(false);
    const s = server(201, { source: { id: '2', name: 'bot', version: '2' } });
    await changeAgent({ ...s.opts, agent: row('1'), change: { action: 'save', content } });
    await changeAgent({ ...s.opts, agent: row('1'), change: { action: 'deploy', content: { ...content, starter: EMPTY_STARTER } } });
    expect(s.bodies.map((b) => b.inherit_change.chat_starter)).toEqual([custom, {}]);
  });
});
