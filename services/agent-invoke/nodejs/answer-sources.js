'use strict';

/**
 * Sources of one answer, read from the full results of the turn's own tool calls
 * (deploy/docs/chat-answer-sources.md). Python parity: answer_sources.py.
 */

const SOURCES_EVENT = 'answer.sources';
const MAX_SOURCES = 30;
const TITLE_MAX = 200;
const URL_MAX = 1000;

const SOURCES_PROMPT =
  "[Sources]\n" +
  "Search the web or documents with your tools before stating facts. Do not add a references or sources section to your answer, even if earlier instructions ask for one, and do not invent sources or URLs. To cite material from an earlier answer, search for it again.";

const TOOL_KINDS = new Map([
  ['tavily-search', 'web'],
  ['tavily-extract', 'web'],
  ['tavily-crawl', 'web'],
  ['naver_search', 'web'],
  ['search_additional_document', 'internal'],
  ['gdrive_search_files', 'internal'],
  ['gdrive_read_file', 'internal'],
]);
// Only for servers whose tool list could not be read.
const KNOWN_SERVERS = new Set(['tavily', 'naver-search', 'didimrag', 'gdrive']);
const NAVER_SKIPPED = new Set(['image', 'adult', 'errata']);
const RANK = { not_searched: 0, failed: 1, empty: 2, found: 3 };

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v.filter(isObject) : []);

function cleanText(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u0020\u007f\u00a0\u3000]+/g, ' ').trim();
  return s ? Array.from(s).slice(0, TITLE_MAX).join('') : null;
}

const ENTITIES = { amp: '&', quot: '"', apos: "'", '#39': "'", lt: '<', gt: '>' };
const naverTitle = (v) => (typeof v === 'string' ? v.replace(/&(amp|quot|apos|#39|lt|gt);/g, (_, e) => ENTITIES[e]) : v);

const URL_RE = /^([Hh][Tt][Tt][Pp][Ss]?):\/\/([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?([/?#].*)?$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const INTERNAL_TLDS = new Set(['localhost', 'local', 'localdomain', 'internal', 'intranet', 'svc', 'lan', 'corp', 'home', 'private', 'cluster', 'arpa', 'test', 'invalid']);
const SECRET_PART = /token|secret|passw|apikey|signature|credential|sessionid|jwt|accesskey|authkey|privatekey/;
const SECRET_KEYS = new Set(['key', 'sig', 'auth', 'pwd', 'sid', 'otp', 'session']);

/** The URL itself when it is a public http(s) address without credentials, else null. */
function safeUrl(v) {
  if (typeof v !== 'string' || !v || Array.from(v).length > URL_MAX) return null;
  if (/[\u0000-\u0020\u007f-\u00a0\u2028\u2029\u3000\\<>"]/.test(v)) return null;
  const m = URL_RE.exec(v);
  if (!m) return null;
  if (m[3] && Number(m[3]) > 65535) return null;
  const labels = m[2].toLowerCase().split('.');
  const tld = labels[labels.length - 1];
  if (labels.length < 2 || !labels.every((l) => LABEL_RE.test(l))) return null;
  if (!/^[a-z]/.test(tld) || INTERNAL_TLDS.has(tld)) return null;
  if (/eyJ[A-Za-z0-9_-]{5,}\.eyJ|tvly-/.test(v)) return null;
  const rest = m[4] || '';
  const q = rest.search(/[?#]/);
  if (q >= 0) {
    for (const pair of rest.slice(q + 1).split(/[&#;?]/)) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const raw = pair.slice(0, eq);
      if (raw.includes('%')) return null;
      const key = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (SECRET_PART.test(key) || SECRET_KEYS.has(key)) return null;
    }
  }
  return v;
}

function urlKey(url) {
  const m = URL_RE.exec(url);
  const rest = (m[4] || '').split('#')[0];
  const q = rest.indexOf('?');
  const path = (q < 0 ? rest : rest.slice(0, q)).replace(/\/+$/, '');
  return `${m[1].toLowerCase()}://${m[2].toLowerCase()}${m[3] ? `:${m[3]}` : ''}${path}${q < 0 ? '' : rest.slice(q)}`;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The calendar date as written, for ISO and RFC 2822 forms. */
function publishedDate(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  let y;
  let mo;
  let d;
  let m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:$|[T ])/.exec(s);
  if (m) [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  else {
    m = /^(?:[A-Za-z]{3},? )?([0-9]{1,2}) ([A-Za-z]{3}) ([0-9]{4})(?:$| )/.exec(s);
    if (!m) return null;
    [y, mo, d] = [Number(m[3]), MONTHS.indexOf(m[2].toLowerCase()) + 1, Number(m[1])];
  }
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  if (y < 1000 || !days || d < 1 || d > days) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function webItem(url, title, date) {
  const safe = safeUrl(url);
  return safe ? { key: `web:${urlKey(safe)}`, title: cleanText(title), published_at: publishedDate(date), url: safe } : null;
}

function driveItem(f) {
  if (!isObject(f) || (f.mime_type || f.mimeType) === 'application/vnd.google-apps.folder') return null;
  const title = cleanText(f.name);
  const url = safeUrl(f.link || f.webViewLink);
  if (!title && !url) return null;
  const id = typeof f.id === 'string' && f.id ? f.id : url || title;
  return { key: `drive:${id}`, title, published_at: null, url };
}

/** → { status, items } or null when the call is not a lookup. */
function extract(tool, out) {
  const failed = { status: 'failed', items: [] };
  if (!isObject(out) || out.ok === false) return failed;
  const r = isObject(out.result) ? out.result : out;
  if (r.ok !== true || r.tool !== tool) return failed;
  let items;
  if (tool === 'tavily-search') items = list(r.results).map((x) => webItem(x.url, x.title, x.published_date));
  else if (tool === 'tavily-extract' || tool === 'tavily-crawl') {
    items = list(r.results).map((x) => webItem(x.url));
    if (!items.length && list(r.failed_results).length) return failed;
  } else if (tool === 'naver_search') {
    if (NAVER_SKIPPED.has(r.service)) return null;
    items = list(r.items).map((x) => webItem(x.link, naverTitle(x.title), x.pubDate));
  } else if (tool === 'search_additional_document') {
    items = list(r.sources).map((x) => {
      const title = cleanText(x.data_nm);
      return title ? { key: `rag:${title}`, title, published_at: null, url: null } : null;
    });
  } else if (tool === 'gdrive_search_files') items = list(r.files).map(driveItem);
  else items = typeof r.content === 'string' ? [driveItem(r.file)] : [];
  items = items.filter(Boolean);
  return { status: items.length ? 'found' : 'empty', items };
}

const MARKER = '\\[([1-9][0-9]?(?: ?, ?[1-9][0-9]?)*)\\](?![(:])';
const CLAIM_MARKER = new RegExp(`[^\\sA-Za-z0-9_\\]\\\\][ \\t]*${MARKER}`);
const HISTORY_MARKER = new RegExp(`(^|[^A-Za-z0-9_\\]\\\\])(?:[ \\t]*${MARKER})+`, 'g');
const REF_WORD = '참고 ?(자료|문헌|문서|레퍼런스|출처)|레퍼런스|출처|references?|bibliography|works cited|sources';
const REF_INLINE = /^[ \t>*-]*(출처|참고 ?(자료|문헌)|sources?|references?)[*_]*[ \t]*[:：]/i;
const REF_TAIL = new RegExp(`(${REF_WORD})[ \\t]*(목록|리스트|list)?[ \\t]*(\\([^)]*\\))?$`, 'i');

function proseLines(text) {
  const out = [];
  let fence = null;
  for (const line of text.split('\n')) {
    const f = /^[ \t]*(```|~~~)/.exec(line);
    if (f) {
      if (!fence) fence = f[1];
      else if (fence === f[1]) fence = null;
    } else if (!fence) out.push(line.replace(/`[^`]*`/g, ' '));
  }
  return out;
}

function isReferenceLine(line) {
  const s = line.trim();
  if (!s || Array.from(s).length > 200) return false;
  if (REF_INLINE.test(s)) return true;
  if (Array.from(s).length > 60) return false;
  const marked = /^(#|\*\*|__|\[|【|<|[0-9]+[.)])/.test(s);
  const bare = s.replace(/^[#*_\[【<( \t]+|^[0-9]+[.)][ \t]*/g, '').replace(/^[#*_\[【<( \t]+/, '').replace(/[*_\]】>) \t:：]+$/, '');
  if (!REF_TAIL.test(bare)) return false;
  return marked || new RegExp(`^(${REF_WORD})[ \\t]*(목록|리스트|list)?$`, 'i').test(bare);
}

/** Whether an answer presents references or numbered citations. */
function claimsSources(text) {
  return proseLines(String(text || '')).some((l) => isReferenceLine(l) || CLAIM_MARKER.test(l));
}

/** Numbers of an earlier answer mean nothing in this one. */
function stripHistoryMarkers(text) {
  return text.replace(HISTORY_MARKER, '$1');
}

// Values made here: the handler drops an `answer.sources` event from anywhere else.
const issued = new WeakSet();
const isIssuedSources = (v) => isObject(v) && issued.has(v);

function createSourceCollector(toolNames, unavailable) {
  const enabled = (toolNames || []).some((n) => TOOL_KINDS.has(n));
  const expected = enabled || (unavailable || []).some((s) => KNOWN_SERVERS.has(s));
  const status = { web: 'not_searched', internal: 'not_searched' };
  const byKey = new Map();
  let broken = false;
  const giveUp = () => {
    broken = true;
    console.warn('agent-invoke: answer sources skipped');
  };

  /** → text to append to what the model reads. */
  function record(tool, out) {
    const kind = TOOL_KINDS.get(tool);
    if (!enabled || broken || !kind) return '';
    try {
      const got = extract(tool, out);
      if (!got) return '';
      if (RANK[got.status] > RANK[status[kind]]) status[kind] = got.status;
      const seen = new Set();
      for (const it of got.items) {
        let s = byKey.get(it.key);
        if (s) {
          for (const f of ['title', 'published_at', 'url']) if (!s[f]) s[f] = it[f];
        } else if (byKey.size < MAX_SOURCES) {
          s = { n: byKey.size + 1, kind, title: it.title, publisher: null, published_at: it.published_at, url: it.url };
          byKey.set(it.key, s);
        }
        if (s) seen.add(s);
      }
      if (!seen.size) return '';
      return `\n\n[Sources] After each sentence that relies on one of these sources, write its number like [1]. Use only these numbers. Do not add a separate references section.${[...seen].map((s) => `\n[${s.n}] ${[s.title, s.url].filter(Boolean).join(' — ')}`).join('')}`;
    } catch (_) {
      giveUp();
      return '';
    }
  }

  /** → the event value, or null when there is nothing to tell. */
  function finish(text) {
    if (broken) return null;
    try {
      if (typeof text !== 'string' || !text.trim()) return null;
      if (!expected && !claimsSources(text)) return null;
      const value = { ...status, sources: [...byKey.values()].map((s) => ({ ...s })) };
      issued.add(value);
      return value;
    } catch (_) {
      giveUp();
      return null;
    }
  }

  return { enabled, record, finish };
}

module.exports = { SOURCES_EVENT, SOURCES_PROMPT, createSourceCollector, safeUrl, claimsSources, stripHistoryMarkers, isIssuedSources };
