'use strict';

/**
 * LLM 도구 인자 정규화 — agent-builder shared/normalization/googleDriveNormalizer.ts 이식.
 * { id } · { value } · { text } 같은 감싼 값, 문자열 숫자, 별칭 필드명(file_id · folder_id ·
 * maxResults · q …)을 Drive v3가 기대하는 평문 값으로 접는다.
 */

const PAGE_MIN = 1;
const PAGE_MAX = 1000;

function isValidZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** 객체면 keys 순서대로 첫 문자열 값을 꺼낸다. 숫자·불리언은 문자열로. */
function pickString(v, keys) {
  if (v == null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object' && !Array.isArray(v)) {
    for (const k of keys) if (typeof v[k] === 'string') return v[k];
  }
  return undefined;
}

function pickInt(v) {
  if (v == null || v === '') return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? Math.floor(v) : undefined;
  if (typeof v === 'string') {
    const n = parseInt(v, 10);
    return Number.isNaN(n) ? undefined : n;
  }
  if (typeof v === 'object' && !Array.isArray(v)) {
    for (const k of ['number', 'value', 'count', 'amount', 'size', 'total']) {
      const n = pickInt(v[k]);
      if (n !== undefined) return n;
    }
  }
  return undefined;
}

function pickQuery(v) {
  if (v == null) return undefined;
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(' ');
  if (typeof v === 'object') {
    const s = pickString(v, ['text', 'value', 'q', 'query']);
    if (s !== undefined) return s;
    const first = Object.values(v).find((x) => typeof x === 'string');
    return typeof first === 'string' ? first : '';
  }
  return pickString(v, []);
}

function alias(n, from, to) {
  if (n[from] != null && n[to] == null) n[to] = n[from];
  delete n[from];
}

/**
 * @param {object} args raw tool arguments
 * @param {string} defaultZone cfg.time_zone
 */
function normalizeDriveArgs(args, defaultZone) {
  const n = { ...(args && typeof args === 'object' && !Array.isArray(args) ? args : {}) };

  alias(n, 'file_id', 'fileId');
  alias(n, 'id', 'fileId');
  alias(n, 'folder_id', 'folderId');
  alias(n, 'parentFolderId', 'folderId');
  alias(n, 'parentId', 'folderId');
  alias(n, 'page_size', 'pageSize');
  alias(n, 'maxResults', 'pageSize'); // 원본은 maxResults를 정규화만 하고 쓰지 않았다
  alias(n, 'max_results', 'pageSize');
  alias(n, 'page_token', 'pageToken');
  alias(n, 'q', 'query');
  alias(n, 'fileName', 'name');
  alias(n, 'mime_type', 'mimeType');
  alias(n, 'order_by', 'orderBy');

  const set = (k, v) => {
    if (v === undefined) delete n[k];
    else n[k] = v;
  };

  if ('fileId' in n) set('fileId', pickString(n.fileId, ['fileId', 'id', 'value', 'text']));
  if ('folderId' in n) set('folderId', pickString(n.folderId, ['id', 'value', 'folderId', 'folder_id']));
  if ('name' in n) set('name', pickString(n.name, ['text', 'value', 'name', 'title']));
  if ('mimeType' in n) set('mimeType', pickString(n.mimeType, ['type', 'value', 'mimeType', 'mime_type']));
  if ('content' in n) set('content', pickString(n.content, ['text', 'value', 'content', 'body']));
  if ('orderBy' in n) set('orderBy', pickString(n.orderBy, ['field', 'value']));
  if ('fields' in n) set('fields', pickString(n.fields, ['value', 'text']));
  if ('pageToken' in n) set('pageToken', pickString(n.pageToken, ['value', 'token']));
  if ('query' in n) set('query', pickQuery(n.query));
  if ('pageSize' in n) {
    const p = pickInt(n.pageSize);
    set('pageSize', p === undefined ? undefined : Math.min(Math.max(p, PAGE_MIN), PAGE_MAX));
  }

  const z = n.timeZone;
  const zone = z && typeof z === 'object' ? z.timeZone || z.zone || z.timezone || z.value : z;
  n.timeZone = zone && isValidZone(String(zone)) ? String(zone) : defaultZone;
  return n;
}

/** Drive 쿼리 문자열 리터럴 escape: \ → \\ , ' → \' (원본은 \ 를 escape하지 않았다). */
function escapeQueryValue(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

// Drive v3 검색어(term) + 연산자로 시작하면 쿼리 문법으로 보고 그대로 넘긴다.
const TERMS =
  'name|fullText|mimeType|modifiedTime|viewedByMeTime|createdTime|trashed|starred|parents|owners|writers|readers|properties|appProperties|visibility|shortcutDetails\\.targetId';
const RAW_QUERY = new RegExp(
  `^[\\s(]*(not\\s+)?((${TERMS})\\s*(!=|<=|>=|=|<|>|\\bcontains\\b|\\bhas\\b|\\bin\\b)|sharedWithMe\\b|'[^']*'\\s+in\\s+)`,
  'i',
);
const WILDCARD_EXT = /^\*\.([A-Za-z0-9]+)$/;

/**
 * gdrive_search_files query → Drive q.
 *  - `*.pdf` → name contains '.pdf' (원본의 `fileExtension =`은 v3 검색어가 아니라 Invalid Value)
 *  - Drive 쿼리 문법 → 그대로
 *  - 그 밖의 평문 → name/fullText contains (원본은 평문을 그대로 보내 Invalid Value)
 * trashed 조건이 없으면 `and trashed = false`를 붙인다.
 * @returns {string} 빈 문자열이면 query 없음
 */
function buildSearchQuery(query) {
  const q = String(query == null ? '' : query).trim();
  if (!q) return '';
  let drive;
  const ext = WILDCARD_EXT.exec(q);
  if (ext) drive = `name contains '.${escapeQueryValue(ext[1])}'`;
  else if (RAW_QUERY.test(q)) drive = q;
  else {
    const v = escapeQueryValue(q);
    drive = `name contains '${v}' or fullText contains '${v}'`;
  }
  if (/\btrashed\s*(=|!=)/i.test(drive)) return drive;
  return `(${drive}) and trashed = false`;
}

module.exports = { normalizeDriveArgs, buildSearchQuery, escapeQueryValue, isValidZone };
