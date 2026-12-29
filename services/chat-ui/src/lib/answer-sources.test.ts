/** Answer sources: the stream event and the stored part, then the real thread view. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { MessageThread, type ChatMessage } from '@/components/MessageThread';
import { DEFAULT_A2UI_CATALOG } from './a2ui-renderer';
import { applyAgUiEvent, type AgUiContentPart } from './ag-ui-client';
import { analyzeCitations, citationTargetId, copyWithSources, focusCitation, readAnswerSources } from './answer-sources';
import { restoredContent } from './chat-history';
import { buildInvokeMessages } from './conversation-history';

const WEB = { n: 1, kind: 'web', title: '시장 보고서', publisher: null, published_at: '2026-03-02', url: 'https://news.example.com/a' };
const DOC = { n: 2, kind: 'internal', title: '인사 규정.pdf', publisher: null, published_at: null, url: null };
const OTHER = { n: 3, kind: 'web', title: null, publisher: null, published_at: null, url: 'https://example.org/b' };
const FOUND = { web: 'found', internal: 'found', sources: [WEB, DOC, OTHER] };
const NONE = { web: 'not_searched', internal: 'not_searched', sources: [] };

const live = (text: string, value: unknown): AgUiContentPart[] =>
  applyAgUiEvent([{ type: 'text', text }], { type: 'CUSTOM', name: 'answer.sources', value }, new Map(), DEFAULT_A2UI_CATALOG).content;
const restored = (text: string, value: object) =>
  restoredContent(text, [{ type: 'text', text }, { type: 'answer-sources', ...value }]);
const thread = (...contents: AgUiContentPart[][]) =>
  renderToStaticMarkup(
    createElement(MessageThread, {
      messages: contents.map((content, i): ChatMessage => ({ id: `m${i}`, role: 'assistant', content })),
      busy: false,
    }),
  );
const part = (v: unknown) => readAnswerSources(v)!;

describe('answer sources', () => {
  it('look the same live and in a reopened chat', () => {
    const text = '시장이 커졌다 [1]. 규정은 그대로다[2].';
    const html = thread(live(text, FOUND));
    expect(thread(restored(text, FOUND))).toBe(html);
    for (const s of ['시장 보고서', '외부 웹', '내부 문서', '2026-03-02', '확인되지 않음', '도메인', 'news.example.com', '원문 링크 없음']) {
      expect(html).toContain(s);
    }
    expect(html).toContain('href="https://news.example.com/a" target="_blank" rel="noopener noreferrer"');
    expect(html).toContain(`aria-controls="${citationTargetId('m0', 1)}"`);
    expect(html).toContain(`id="${citationTargetId('m0', 1)}"`);
    expect(buildInvokeMessages([{ role: 'assistant', content: live(text, FOUND) }], 'again')[0].content).toBe(text);
  });

  it('keep what was only retrieved apart', () => {
    const html = thread(live('커졌다 [1].', FOUND));
    const [cited, rest] = html.split('조회했지만 인용 표시가 없는 자료');
    expect(cited).toContain('시장 보고서');
    expect(cited).not.toContain('인사 규정.pdf');
    expect(rest).toContain('인사 규정.pdf');
  });

  it('link each answer to its own items', () => {
    const html = thread(live('가 [1]', FOUND), live('나 [1]', FOUND));
    for (const id of ['m0', 'm1']) {
      expect(html).toContain(`aria-controls="${citationTargetId(id, 1)}"`);
      expect(html).toContain(`id="${citationTargetId(id, 1)}"`);
    }
    const other = { id: citationTargetId('m1', 2), scrollIntoView: vi.fn(), focus: vi.fn() };
    const target = { id: citationTargetId('m1', 1), scrollIntoView: vi.fn(), focus: vi.fn() };
    focusCitation({ querySelectorAll: () => [other, target] } as unknown as ParentNode, 'm1', 1);
    expect(other.focus).not.toHaveBeenCalled();
    expect(target.scrollIntoView).toHaveBeenCalled();
    expect(target.focus).toHaveBeenCalled();
  });

  it('leave code alone and read grouped markers', () => {
    const text = '`x [1]`\n\n```\n값 [2]\n```\n\narr[3] 그리고 값 [1, 2][3]';
    expect([...analyzeCitations([text], part(FOUND)).cited]).toEqual([1, 2, 3]);
    const code = '`x [1]`\n\n```\n값 [2]\n```';
    expect(analyzeCitations([code], part(FOUND)).cited.size).toBe(0);
    expect(thread(live(code, FOUND))).not.toContain('aria-controls');
  });

  it('do not pass off what the model made up', () => {
    const text = '주장 [9]. [링크](https://made.up.example.com/x) 와 [원문](https://news.example.com/a/)\n\n## 참고자료\n- 지어낸 백서';
    const a = analyzeCitations([text], part(FOUND));
    expect(a.unknown).toEqual([9]);
    expect([...a.cited]).toEqual([1]);
    const html = thread(live(text, FOUND));
    expect(html).not.toContain(`aria-controls="${citationTargetId('m0', 9)}"`);
    expect(html).toContain('확인되지 않은 인용 번호: [9]');
    expect(html).not.toContain('href="https://made.up.example.com/x"');
    expect(html).toContain('미확인 링크');
    expect(html).toContain('지어낸 백서');
    expect(html).toContain('모델이 작성한 내용');
  });

  it.each([
    ['not_searched', '외부 출처 미조회'],
    ['empty', '외부 출처 조회 결과 없음'],
    ['failed', '외부 출처 조회 실패'],
  ])('say why there is no web source (%s)', (web, label) => {
    const html = thread(live('답', { ...NONE, web }));
    expect(html).toContain(label);
    if (web !== 'not_searched') expect(html).not.toContain('미조회');
  });

  it('point to earlier answers without reusing their sources', () => {
    const html = thread(live('가 [1]', FOUND), live('나 [1]', NONE));
    expect(html).toContain('앞선 답변의 출처');
    expect(html).not.toContain(`aria-controls="${citationTargetId('m1', 1)}"`);
  });

  it('drop unsafe links and escape text', () => {
    const bad = { ...FOUND, sources: [{ ...WEB, title: '<img src=x onerror=alert(1)>', url: 'javascript:alert(1)' }] };
    const html = thread(live('가 [1]', bad));
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
    expect(readAnswerSources({ web: 'odd' })).toBeNull();
  });

  it('change nothing in answers without them', () => {
    const html = thread(restoredContent('가 [1] https://example.com', []));
    expect(html).toContain('href="https://example.com"');
    expect(html).not.toMatch(/미조회|미확인|aria-controls/);
  });

  it('go along when the answer is copied', () => {
    const p = part(FOUND);
    const out = copyWithSources('가 [1]', p, analyzeCitations(['가 [1]'], p));
    expect(out).toBe(
      '가 [1]\n\n인용한 출처\n[1] 시장 보고서 — https://news.example.com/a\n\n조회했지만 인용 표시가 없는 자료\n[2] 인사 규정.pdf\n[3] 제목 확인되지 않음 — https://example.org/b',
    );
    const none = part(NONE);
    expect(copyWithSources('가', none, analyzeCitations(['가'], none))).toBe('가');
  });
});
