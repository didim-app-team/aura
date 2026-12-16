/**
 * Aura MCP bundle — Google Drive (nodejs). Entrypoint: main:factory
 *
 * Ported from the agent-builder gdrive server: same tool names and input fields, but
 * credentials come from Aura bundle inputs (admin OAuth client + per-user refresh token)
 * instead of the agent-builder PG, and Drive v3 is called with fetch (no googleapis).
 */
'use strict';

const { createTokenSource } = require('./lib/google-auth');
const { createDriveClient, fileView, fileDetailView, num } = require('./lib/drive-api');
const { normalizeDriveArgs, buildSearchQuery, isValidZone } = require('./lib/normalize');

const DEFAULT_ZONE = 'Asia/Seoul';
const DEFAULT_MAX_READ_CHARS = 50_000;
const DEFAULT_MAX_BINARY_BYTES = 32_768;

const LIST_FIELDS = 'nextPageToken, files(id, name, mimeType, modifiedTime, size, webViewLink)';
const INFO_FIELDS =
  'id, name, mimeType, size, createdTime, modifiedTime, description, parents, webViewLink, thumbnailLink, ' +
  'starred, trashed, shared, owners(displayName, emailAddress), lastModifyingUser(displayName, emailAddress)';
const CREATE_FIELDS = 'id, name, mimeType, webViewLink, parents';
const ABOUT_FIELDS = 'user(displayName, emailAddress, photoLink, permissionId), storageQuota(limit, usage)';

const GOOGLE_APPS = 'application/vnd.google-apps.';
/** 구글 문서 → export MIME (원본과 동일 · 드로잉은 PNG를 base64로) */
const EXPORT_AS = {
  'application/vnd.google-apps.document': 'text/markdown',
  'application/vnd.google-apps.spreadsheet': 'text/csv', // 첫 시트만 (Drive export 동작)
  'application/vnd.google-apps.presentation': 'text/plain',
  'application/vnd.google-apps.drawing': 'image/png',
  'application/vnd.google-apps.script': 'application/vnd.google-apps.script+json',
};
/** 내용을 넣어 만들 때 업로드 후 변환할 원본 MIME */
const IMPORT_FROM = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
};

const TEXT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-javascript',
  'application/yaml',
  'application/x-yaml',
  'application/x-sh',
  'application/sql',
  'application/x-ndjson',
  'application/vnd.google-apps.script+json',
  'image/svg+xml',
]);

function isTextMime(m) {
  const base = String(m || '').split(';')[0].trim().toLowerCase();
  return base.startsWith('text/') || TEXT_MIMES.has(base) || /\+(json|xml)$/.test(base);
}

const PAGE_SIZE = { type: 'integer', minimum: 1, maximum: 1000, description: '페이지 크기 (기본 10)' };
const PAGE_TOKEN = { type: 'string', description: '이전 결과의 next_page_token (다음 페이지)' };

const TOOLS = [
  {
    name: 'gdrive_get_current_time',
    description: '현재 날짜·시간·요일을 조회합니다. "어제 수정한 파일"처럼 상대 날짜를 계산하기 전에 쓰세요.',
    inputSchema: {
      type: 'object',
      properties: { timeZone: { type: 'string', description: 'IANA 시간대 (기본: 번들 설정, 예: America/New_York)' } },
    },
  },
  {
    name: 'gdrive_list_files',
    description: '구글 드라이브 파일 목록을 조회합니다(휴지통 제외). 페이지 크기·정렬·필드를 지정할 수 있습니다.',
    inputSchema: {
      type: 'object',
      properties: {
        pageSize: PAGE_SIZE,
        orderBy: { type: 'string', description: "정렬 (기본 'modifiedTime desc', 예: 'name', 'createdTime desc')" },
        fields: { type: 'string', description: `반환 필드 (기본: ${LIST_FIELDS}). 지정하면 Drive 원본 형태로 반환` },
        pageToken: PAGE_TOKEN,
      },
    },
  },
  {
    name: 'gdrive_search_files',
    description:
      "구글 드라이브에서 파일을 검색합니다(휴지통 제외). 평문 키워드는 파일명·본문에서 찾고, '*.pdf'는 확장자로, Drive 쿼리 문법(예: name contains 'report' and mimeType = 'application/pdf')은 그대로 씁니다.",
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          description:
            "키워드 · '*.확장자' · Drive 쿼리 (예: fullText contains 'keyword', mimeType contains 'image', modifiedTime > '2026-01-01T00:00:00', 'FOLDER_ID' in parents)",
        },
        pageSize: PAGE_SIZE,
        fields: { type: 'string', description: '반환 필드. 지정하면 Drive 원본 형태로 반환' },
        pageToken: PAGE_TOKEN,
      },
    },
  },
  {
    name: 'gdrive_read_file',
    description:
      '파일 내용을 읽습니다. Google 문서는 Markdown, 스프레드시트는 CSV(첫 시트), 프레젠테이션은 텍스트로 변환합니다. 텍스트 파일은 UTF-8, 작은 바이너리는 base64. 긴 내용은 잘립니다(truncated).',
    inputSchema: {
      type: 'object',
      required: ['fileId'],
      properties: { fileId: { type: 'string', description: '읽을 파일 ID (목록·검색 결과의 id)' } },
    },
  },
  {
    name: 'gdrive_get_file_info',
    description: '파일 상세 정보(이름·형식·크기·생성/수정 시각·소유자·상위 폴더·링크 등)를 조회합니다.',
    inputSchema: {
      type: 'object',
      required: ['fileId'],
      properties: {
        fileId: { type: 'string', description: '조회할 파일 ID' },
        fields: { type: 'string', description: '반환 필드 (기본: 주요 메타데이터). 지정하면 Drive 원본 형태로 반환' },
      },
    },
  },
  {
    name: 'gdrive_get_user_info',
    description: '연결된 구글 드라이브 계정(이름·이메일)과 저장 용량을 조회합니다.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'gdrive_create_file',
    description:
      '새 파일을 만듭니다. 일반 파일은 content가 필요합니다. Google 문서(content=텍스트)·스프레드시트(content=CSV)는 내용을 넣어 변환 생성하고, 그 밖의 Google 형식은 빈 파일로 만듭니다.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: '새 파일 이름' },
        content: { type: 'string', description: '파일 텍스트 내용' },
        mimeType: {
          type: 'string',
          description: "MIME 타입 (기본 'text/plain', 예: 'text/html', 'application/vnd.google-apps.document')",
        },
        folderId: { type: 'string', description: '파일을 만들 폴더 ID (기본: 내 드라이브 루트)' },
      },
    },
  },
];

function str(v) {
  return v == null ? '' : String(v).trim();
}

function intCfg(v, dflt, min, max) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** client_id is a plain admin value (cfg); client_secret · refresh_token are secrets. */
function resolveCreds(cfg, secrets) {
  const s = secrets && typeof secrets === 'object' && !Array.isArray(secrets) ? secrets : {};
  const creds = {
    client_id: str(cfg.client_id) || str(s.client_id),
    client_secret: str(s.client_secret),
    refresh_token: str(s.refresh_token),
  };
  const missing = Object.keys(creds).filter((k) => !creds[k]);
  return missing.length ? { ok: false, missing } : { ok: true, creds };
}

function currentTime(timeZone) {
  const now = new Date();
  const fmt = (opts) => new Intl.DateTimeFormat('ko-KR', { timeZone, ...opts }).format(now);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(now);
  const p = (t) => parts.find((x) => x.type === t).value;
  return {
    ok: true,
    tool: 'gdrive_get_current_time',
    time_zone: timeZone,
    date: `${p('year')}-${p('month')}-${p('day')}`,
    time: `${p('hour')}:${p('minute')}:${p('second')}`,
    day_of_week: fmt({ weekday: 'long' }),
    local: fmt({ dateStyle: 'full', timeStyle: 'medium' }),
    iso: now.toISOString(),
    timestamp: Math.floor(now.getTime() / 1000),
  };
}

/** UTF-8 디코드 + maxChars 자르기. cut=Range로 중간에서 끊긴 경우(끝의 깨진 문자 제거). */
function decodeText(buf, maxChars, cut) {
  let text = new TextDecoder('utf-8').decode(buf);
  if (cut) text = text.replace(/�+$/, '');
  if (text.length > maxChars) return { content: text.slice(0, maxChars), truncated: true };
  return { content: text, truncated: Boolean(cut) };
}

/**
 * @param {object} cfg — client_id · time_zone · max_read_chars · max_binary_bytes (+ tests only: fetchImpl)
 * @param {object|null} secrets — { client_secret, refresh_token } selected by mcp-invoke
 */
function factory(cfg, secrets) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const zone = str(c.time_zone) && isValidZone(str(c.time_zone)) ? str(c.time_zone) : DEFAULT_ZONE;
  const maxChars = intCfg(c.max_read_chars, DEFAULT_MAX_READ_CHARS, 1000, 1_000_000);
  const maxBinary = intCfg(c.max_binary_bytes, DEFAULT_MAX_BINARY_BYTES, 0, 5_000_000);
  const fetchImpl = c.fetchImpl || globalThis.fetch;
  const resolved = resolveCreds(c, secrets);
  const drive = resolved.ok ? createDriveClient(createTokenSource(resolved.creds, fetchImpl), fetchImpl) : null;

  function listResult(tool, res, custom, extra) {
    const files = res.data.files || [];
    return {
      ok: true,
      tool,
      ...extra,
      count: files.length,
      files: custom ? files : files.map(fileView),
      next_page_token: res.data.nextPageToken,
    };
  }

  /** 바이너리 → base64 (maxBinary 이하만) */
  function binaryResult(base, buf) {
    if (buf.length > maxBinary) return { ...base, encoding: null, content: null, reason: 'binary_too_large' };
    return { ...base, encoding: 'base64', content: buf.toString('base64'), truncated: false };
  }

  const handlers = {
    async gdrive_list_files(a) {
      const custom = Boolean(a.fields);
      const res = await drive.listFiles({
        q: 'trashed = false',
        pageSize: a.pageSize || 10,
        orderBy: str(a.orderBy) || 'modifiedTime desc',
        fields: custom ? a.fields : LIST_FIELDS,
        pageToken: a.pageToken,
      });
      if (!res.ok) return res;
      return listResult('gdrive_list_files', res, custom);
    },

    async gdrive_search_files(a) {
      const q = buildSearchQuery(a.query);
      if (!q) return { ok: false, error: 'query_required' };
      const custom = Boolean(a.fields);
      const res = await drive.listFiles({
        q,
        pageSize: a.pageSize || 10,
        fields: custom ? a.fields : LIST_FIELDS,
        pageToken: a.pageToken,
      });
      if (!res.ok) return { ...res, query: q };
      return listResult('gdrive_search_files', res, custom, { query: q });
    },

    async gdrive_read_file(a) {
      const fileId = str(a.fileId);
      if (!fileId) return { ok: false, error: 'file_id_required' };
      const meta = await drive.getFile(fileId, 'id, name, mimeType, size');
      if (!meta.ok) return meta;
      const f = meta.data;
      const mime = f.mimeType || 'application/octet-stream';
      const base = { ok: true, tool: 'gdrive_read_file', file: { id: f.id || fileId, name: f.name, mime_type: mime } };

      if (mime.startsWith(GOOGLE_APPS)) {
        const exportMime = EXPORT_AS[mime];
        if (!exportMime) return { ok: false, error: 'unsupported_mime_type', mime_type: mime };
        const text = isTextMime(exportMime);
        const res = await drive.exportFile(fileId, exportMime, text ? 'text' : 'bytes');
        if (!res.ok) return res;
        const out = { ...base, mime_type: exportMime };
        if (!text) return binaryResult(out, res.data);
        const s = String(res.data);
        return s.length > maxChars
          ? { ...out, encoding: 'utf-8', content: s.slice(0, maxChars), truncated: true }
          : { ...out, encoding: 'utf-8', content: s, truncated: false };
      }

      const size = num(f.size);
      const out = { ...base, mime_type: mime, size };
      if (size === 0) return { ...out, encoding: isTextMime(mime) ? 'utf-8' : null, content: '', truncated: false };

      if (isTextMime(mime)) {
        // UTF-8 한 글자 ≤ 4바이트 → maxChars*4 바이트만 받으면 충분하다.
        const limit = maxChars * 4;
        const ranged = size === undefined || size > limit;
        const res = await drive.downloadFile(fileId, ranged ? limit : undefined);
        if (!res.ok) return res;
        const cut = ranged && (size === undefined ? res.data.length >= limit : size > res.data.length);
        return { ...out, encoding: 'utf-8', ...decodeText(res.data, maxChars, cut) };
      }

      if (size !== undefined && size > maxBinary) {
        return { ...out, encoding: null, content: null, reason: 'binary_too_large' };
      }
      const res = await drive.downloadFile(fileId, maxBinary + 1);
      if (!res.ok) return res;
      return binaryResult(out, res.data);
    },

    async gdrive_get_file_info(a) {
      const fileId = str(a.fileId);
      if (!fileId) return { ok: false, error: 'file_id_required' };
      const custom = Boolean(a.fields);
      const res = await drive.getFile(fileId, custom ? a.fields : INFO_FIELDS);
      if (!res.ok) return res;
      return { ok: true, tool: 'gdrive_get_file_info', file: custom ? res.data : fileDetailView(res.data) };
    },

    async gdrive_get_user_info() {
      const res = await drive.about(ABOUT_FIELDS);
      if (!res.ok) return res;
      const u = res.data.user || {};
      const q = res.data.storageQuota || {};
      return {
        ok: true,
        tool: 'gdrive_get_user_info',
        name: u.displayName,
        email: u.emailAddress,
        photo: u.photoLink,
        permission_id: u.permissionId,
        storage: { limit: num(q.limit), usage: num(q.usage) },
      };
    },

    async gdrive_create_file(a) {
      const name = str(a.name);
      if (!name) return { ok: false, error: 'name_required' };
      const mimeType = str(a.mimeType) || 'text/plain';
      const meta = { name };
      const folderId = str(a.folderId);
      if (folderId) meta.parents = [folderId];
      const hasContent = typeof a.content === 'string';

      let res;
      let contentIgnored;
      if (mimeType.startsWith(GOOGLE_APPS)) {
        meta.mimeType = mimeType;
        const importFrom = IMPORT_FROM[mimeType];
        if (hasContent && importFrom) {
          res = await drive.createMultipart(meta, importFrom, a.content, CREATE_FIELDS);
        } else {
          if (hasContent && a.content !== '') contentIgnored = true;
          res = await drive.createMetadataOnly(meta, CREATE_FIELDS);
        }
      } else {
        if (!hasContent) return { ok: false, error: 'content_required' };
        res = await drive.createMultipart(meta, mimeType, a.content, CREATE_FIELDS);
      }
      if (!res.ok) return res;
      const out = { ok: true, tool: 'gdrive_create_file', file: { ...fileView(res.data), parents: res.data.parents } };
      if (contentIgnored) out.content_ignored = true;
      return out;
    },
  };

  return {
    async listTools() {
      return { ok: true, tools: TOOLS };
    },
    async runTool(ctx) {
      const tool = ctx && ctx.tool;
      // mcp-invoke passes ctx.arguments; ctx.input kept for scaffold-style callers.
      const raw = (ctx && (ctx.arguments || ctx.input)) || {};
      const args = normalizeDriveArgs(raw, zone);

      if (tool === 'gdrive_get_current_time') return currentTime(args.timeZone);
      const handler = Object.prototype.hasOwnProperty.call(handlers, tool) ? handlers[tool] : null;
      if (!handler) return { ok: false, error: 'unknown_tool', tool: tool || null };
      if (!resolved.ok) return { ok: false, error: 'secrets_unresolved', missing: resolved.missing };
      return handler(args);
    },
  };
}

module.exports = { factory, TOOLS };
