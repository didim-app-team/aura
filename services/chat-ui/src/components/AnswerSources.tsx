import { useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import {
  CITED_LABEL,
  UNCITED_LABEL,
  citationPlugins,
  citationTargetId,
  domainOf,
  focusCitation,
  type AnswerSource,
  type AnswerSourcesPart,
  type CitationAnalysis,
} from '@/lib/answer-sources';

const UNKNOWN = '확인되지 않음';

export function CitedMarkdown({ text, part, scope }: { text: string; part: AnswerSourcesPart; scope: string }) {
  const plugins = useMemo(() => citationPlugins(part), [part]);
  const components = useMemo<Components>(
    () => ({
      button: ({ node: _node, children, ...props }) => {
        const n = Number((props as Record<string, unknown>)['data-citation']);
        return (
          <button
            type="button"
            aria-label={`출처 ${n} 보기`}
            aria-controls={citationTargetId(scope, n)}
            className="mx-0.5 rounded px-0.5 align-baseline text-xs font-medium text-[var(--aura-chat-accent)] hover:bg-[#EEF1FE] focus-visible:outline-2 focus-visible:outline-[var(--aura-chat-accent)]"
            onClick={(e) => focusCitation(e.currentTarget.closest('article'), scope, n)}
          >
            {children}
          </button>
        );
      },
      a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
      span: ({ node: _node, children, ...props }) => {
        const url = (props as Record<string, unknown>)['data-unverified'];
        if (typeof url !== 'string') return <span {...props}>{children}</span>;
        return (
          <span title={url} className="break-all text-[var(--aura-chat-muted)]">
            {children}
            <span className="ml-1 rounded bg-[#F2F3F7] px-1 text-[10px]">미확인 링크</span>
          </span>
        );
      },
    }),
    [scope],
  );
  return (
    <ReactMarkdown remarkPlugins={plugins} components={components}>
      {text}
    </ReactMarkdown>
  );
}

function SourceItem({ s, scope }: { s: AnswerSource; scope: string }) {
  const facts: [string, string][] = [
    ['발행기관', s.publisher ?? UNKNOWN],
    ['발행일', s.publishedAt ?? UNKNOWN],
  ];
  if (s.kind === 'web' && s.url) facts.push(['도메인', domainOf(s.url)]);
  return (
    <li
      id={citationTargetId(scope, s.n)}
      tabIndex={-1}
      className="flex gap-2 rounded-md px-2 py-1.5 outline-none focus:bg-[#EEF1FE] focus:ring-1 focus:ring-[var(--aura-chat-accent)]"
    >
      <span className="shrink-0 font-medium text-[var(--aura-chat-accent)]">[{s.n}]</span>
      <div className="min-w-0 flex-1">
        <p className="break-words text-[var(--aura-chat-ink)]">
          <span className="mr-1.5 rounded bg-[#F2F3F7] px-1.5 py-0.5 text-[10px] text-[var(--aura-chat-muted)]">
            {s.kind === 'web' ? '외부 웹' : '내부 문서'}
          </span>
          <span className="font-medium">{s.title ?? `제목 ${UNKNOWN}`}</span>
        </p>
        <dl className="mt-0.5 flex flex-wrap gap-x-3 text-[11px] text-[var(--aura-chat-muted)]">
          {facts.map(([k, v]) => (
            <div key={k} className="flex gap-1">
              <dt>{k}:</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        {s.url ? (
          <a
            href={s.url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-0.5 block break-all text-[11px] text-[var(--aura-chat-accent)] underline"
          >
            {s.url}
          </a>
        ) : (
          <p className="mt-0.5 text-[11px] text-[var(--aura-chat-muted)]">원문 링크 없음</p>
        )}
      </div>
    </li>
  );
}

const WEB_STATUS = {
  not_searched: ['외부 출처 미조회', '이 답변을 만들면서 외부 자료를 조회하지 않았습니다.'],
  empty: ['외부 출처 조회 결과 없음', '외부 자료를 조회했지만 표시할 결과가 없습니다.'],
  failed: ['외부 출처 조회 실패', '외부 자료 조회가 실패했거나 실행되지 않았습니다.'],
  found: null,
};

export function AnswerSources({
  part,
  analysis,
  scope,
  earlier,
}: {
  part: AnswerSourcesPart;
  analysis: CitationAnalysis;
  scope: string;
  /** An earlier answer in this chat had sources. */
  earlier: boolean;
}) {
  const cited = part.sources.filter((s) => analysis.cited.has(s.n));
  const rest = part.sources.filter((s) => !analysis.cited.has(s.n));
  const web = WEB_STATUS[part.web];
  const notes: string[] = [];
  if (part.internal === 'empty') notes.push('내부 문서 조회 결과 없음');
  if (part.internal === 'failed') notes.push('내부 문서 조회 실패');
  if (earlier && !part.sources.length) notes.push('앞선 답변의 출처는 해당 답변 아래에서 확인할 수 있습니다.');
  if (analysis.unknown.length) notes.push(`확인되지 않은 인용 번호: ${analysis.unknown.map((n) => `[${n}]`).join(' ')}`);
  if (analysis.bodyReferences) notes.push('본문의 참고자료·출처 표기는 모델이 작성한 내용이며, 확인된 출처 목록이 아닙니다.');
  if (analysis.unverifiedLinks) notes.push('본문의 «미확인 링크»는 이번 답변에서 조회한 자료에 없는 주소입니다.');
  const group = (label: string, list: AnswerSource[]) =>
    list.length ? (
      <div>
        <h3 className="mb-1 px-2 font-medium text-[var(--aura-chat-ink)]">{label}</h3>
        <ol>
          {list.map((s) => (
            <SourceItem key={s.n} s={s} scope={scope} />
          ))}
        </ol>
      </div>
    ) : null;
  return (
    <section
      aria-label="답변 출처"
      className="flex w-full flex-col gap-2 rounded-lg border border-[var(--aura-chat-border)] bg-white p-2 text-left text-xs text-[var(--aura-chat-muted)]"
    >
      {web ? (
        <p className="px-2">
          <span className="font-medium text-[var(--aura-chat-ink)]">{web[0]}</span>{' '}
          {web[1]}
        </p>
      ) : null}
      {group(CITED_LABEL, cited)}
      {group(UNCITED_LABEL, rest)}
      {notes.map((t) => (
        <p key={t} className="px-2">
          {t}
        </p>
      ))}
    </section>
  );
}
