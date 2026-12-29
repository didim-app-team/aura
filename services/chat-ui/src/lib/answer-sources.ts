/** Sources the runtime collected for one answer (deploy/docs/chat-answer-sources.md). */
import Markdown, { type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';

export type LookupStatus = 'not_searched' | 'found' | 'empty' | 'failed';

export type AnswerSource = {
  n: number;
  kind: 'web' | 'internal';
  title: string | null;
  publisher: string | null;
  publishedAt: string | null;
  url: string | null;
};

export type AnswerSourcesPart = {
  type: 'answer-sources';
  web: LookupStatus;
  internal: LookupStatus;
  sources: AnswerSource[];
};

const STATUSES = new Set<unknown>(['not_searched', 'found', 'empty', 'failed']);
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);

function httpUrl(v: unknown): string | null {
  const s = str(v);
  if (!s || !/^https?:\/\//i.test(s)) return null;
  try {
    const u = new URL(s);
    return u.username || u.password ? null : s;
  } catch {
    return null;
  }
}

/** `CUSTOM answer.sources` value or the stored part → content part. */
export function readAnswerSources(raw: unknown): AnswerSourcesPart | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (!STATUSES.has(v.web) || !STATUSES.has(v.internal) || !Array.isArray(v.sources)) return null;
  const sources: AnswerSource[] = [];
  for (const s of v.sources as Record<string, unknown>[]) {
    if (!s || !Number.isInteger(s.n) || (s.n as number) < 1 || sources.some((x) => x.n === s.n)) continue;
    if (s.kind !== 'web' && s.kind !== 'internal') continue;
    sources.push({
      n: s.n as number,
      kind: s.kind,
      title: str(s.title),
      publisher: str(s.publisher),
      publishedAt: str(s.published_at),
      url: httpUrl(s.url),
    });
  }
  return { type: 'answer-sources', web: v.web as LookupStatus, internal: v.internal as LookupStatus, sources };
}

export function domainOf(url: string): string {
  return new URL(url).hostname;
}

function urlKey(url: string): string | null {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return null;
  }
}

export type CitationAnalysis = {
  cited: Set<number>;
  unknown: number[];
  unverifiedLinks: boolean;
  bodyReferences: boolean;
};

type MdNode = {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, string> };
};

const MARKER = /\[([1-9][0-9]?(?: ?, ?[1-9][0-9]?)*)\]/g;

const element = (hName: string, hProperties: Record<string, string>, children: MdNode[]): MdNode => ({
  type: 'answerSource',
  data: { hName, hProperties },
  children,
});

function splitMarkers(text: string, known: Set<number>, out: CitationAnalysis): MdNode[] {
  const nodes: MdNode[] = [];
  let plain = '';
  let at = 0;
  let linked = false; // the previous marker ended right here
  for (const m of text.matchAll(MARKER)) {
    const start = m.index ?? 0;
    const before = text[start - 1] ?? '';
    const chained: boolean = linked && start === at;
    plain += text.slice(at, start);
    at = start + m[0].length;
    linked = chained || !/[A-Za-z0-9_\]\\]/.test(before);
    if (!linked) {
      plain += m[0];
      continue;
    }
    for (const n of m[1].split(',').map(Number)) {
      if (!known.has(n)) {
        if (!out.unknown.includes(n)) out.unknown.push(n);
        plain += `[${n}]`;
        continue;
      }
      out.cited.add(n);
      if (plain) nodes.push({ type: 'text', value: plain });
      plain = '';
      nodes.push(element('button', { dataCitation: String(n) }, [{ type: 'text', value: `[${n}]` }]));
    }
  }
  plain += text.slice(at);
  if (plain) nodes.push({ type: 'text', value: plain });
  return nodes;
}

/** remark plugin: turns known markers into buttons and defuses links the runtime did not collect. */
export function remarkCitations(part: AnswerSourcesPart, out: CitationAnalysis = emptyAnalysis()) {
  const known = new Set(part.sources.map((s) => s.n));
  const byUrl = new Map<string, number>();
  for (const s of part.sources) {
    const k = s.url && urlKey(s.url);
    if (k) byUrl.set(k, s.n);
  }
  return () => (tree: unknown) => {
    const root = tree as MdNode;
    const defs = new Map<string, string>();
    const collect = (node: MdNode) => {
      if (node.type === 'definition' && node.identifier) defs.set(node.identifier, node.url ?? '');
      node.children?.forEach(collect);
    };
    collect(root);
    const walk = (node: MdNode) => {
      if (!node.children) return;
      node.children = node.children.flatMap((c): MdNode[] => {
        if (c.type === 'text') return splitMarkers(c.value ?? '', known, out);
        if (c.type === 'link' || c.type === 'linkReference') {
          const url = (c.type === 'link' ? c.url : defs.get(c.identifier ?? '')) ?? '';
          if (!/^https?:/i.test(url)) return [c];
          const n = byUrl.get(urlKey(url) ?? '');
          if (n !== undefined) {
            out.cited.add(n);
            return [{ type: 'link', url, children: c.children }];
          }
          out.unverifiedLinks = true;
          return [element('span', { dataUnverified: url }, c.children ?? [])];
        }
        walk(c);
        return [c];
      });
    };
    walk(root);
  };
}

const emptyAnalysis = (): CitationAnalysis => ({ cited: new Set(), unknown: [], unverifiedLinks: false, bodyReferences: false });

// Same reading of reference headings as agent-invoke answer-sources.js.
const REF_WORD = '참고 ?(자료|문헌|문서|레퍼런스|출처)|레퍼런스|출처|references?|bibliography|works cited|sources';
const REF_INLINE = /^[ \t>*-]*(출처|참고 ?(자료|문헌)|sources?|references?)[*_]*[ \t]*[:：]/i;
const REF_TAIL = new RegExp(`(${REF_WORD})[ \\t]*(목록|리스트|list)?[ \\t]*(\\([^)]*\\))?$`, 'i');
const REF_ONLY = new RegExp(`^(${REF_WORD})[ \\t]*(목록|리스트|list)?$`, 'i');

function hasReferenceLine(text: string): boolean {
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const f = /^[ \t]*(```|~~~)/.exec(line);
    if (f) {
      if (!fence) fence = f[1];
      else if (fence === f[1]) fence = null;
      continue;
    }
    const s = fence ? '' : line.replace(/`[^`]*`/g, ' ').trim();
    const len = Array.from(s).length;
    if (!s || len > 200) continue;
    if (REF_INLINE.test(s)) return true;
    if (len > 60) continue;
    const bare = s
      .replace(/^[#*_[【<( \t]+|^[0-9]+[.)][ \t]*/g, '')
      .replace(/^[#*_[【<( \t]+/, '')
      .replace(/[*_\]】>) \t:：]+$/, '');
    if (REF_TAIL.test(bare) && (/^(#|\*\*|__|[[【<]|[0-9]+[.)])/.test(s) || REF_ONLY.test(bare))) return true;
  }
  return false;
}

export function citationPlugins(part: AnswerSourcesPart, out?: CitationAnalysis): Options['remarkPlugins'] {
  return [remarkGfm, remarkCitations(part, out)];
}

const analyzed = new WeakMap<AnswerSourcesPart, { key: string; out: CitationAnalysis }>();

/** What the texts of one answer cite, read with the same parser that renders them. */
export function analyzeCitations(texts: string[], part: AnswerSourcesPart): CitationAnalysis {
  // The thread re-renders on every streamed token of a later answer.
  const key = texts.join('\u0000');
  const hit = analyzed.get(part);
  if (hit?.key === key) return hit.out;
  const out = emptyAnalysis();
  analyzed.set(part, { key, out });
  for (const t of texts) {
    // `Markdown` is a plain function without hooks, so it can run the plugin here.
    Markdown({ children: t, remarkPlugins: citationPlugins(part, out) });
    if (hasReferenceLine(t)) out.bodyReferences = true;
  }
  return out;
}

export const CITED_LABEL = '인용한 출처';
export const UNCITED_LABEL = '조회했지만 인용 표시가 없는 자료';

export function copyWithSources(text: string, part: AnswerSourcesPart, a: CitationAnalysis): string {
  const section = (label: string, list: AnswerSource[]) =>
    list.length
      ? [`${label}\n${list.map((s) => `[${s.n}] ${s.title ?? '제목 확인되지 않음'}${s.url ? ` — ${s.url}` : ''}`).join('\n')}`]
      : [];
  return [
    text,
    ...section(CITED_LABEL, part.sources.filter((s) => a.cited.has(s.n))),
    ...section(UNCITED_LABEL, part.sources.filter((s) => !a.cited.has(s.n))),
  ].join('\n\n');
}

export const citationTargetId = (scope: string, n: number) => `answer-source-${scope}-${n}`;

/** Looks only inside one answer: the builder's test chat may be open over the main one. */
export function focusCitation(answer: ParentNode | null, scope: string, n: number) {
  const id = citationTargetId(scope, n);
  const el = Array.from(answer?.querySelectorAll<HTMLElement>('li[id]') ?? []).find((x) => x.id === id);
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el?.focus({ preventScroll: true });
}
