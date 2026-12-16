'use strict';

const assert = require('assert');
const { factory } = require('./main');
const { normalizeDriveArgs, buildSearchQuery, escapeQueryValue } = require('./lib/normalize');

const SECRETS = { client_secret: 'sec-lab', refresh_token: 'rt-lab' };
const CFG = { client_id: 'cid-lab', time_zone: 'Asia/Seoul' };

const FILES = {
  doc1: { id: 'doc1', name: '회의록', mimeType: 'application/vnd.google-apps.document', modifiedTime: '2026-12-15T01:00:00.000Z' },
  sheet1: { id: 'sheet1', name: '예산', mimeType: 'application/vnd.google-apps.spreadsheet' },
  slide1: { id: 'slide1', name: '발표', mimeType: 'application/vnd.google-apps.presentation' },
  draw1: { id: 'draw1', name: '그림', mimeType: 'application/vnd.google-apps.drawing' },
  folder1: { id: 'folder1', name: '폴더', mimeType: 'application/vnd.google-apps.folder' },
  txt1: { id: 'txt1', name: 'notes.txt', mimeType: 'text/plain', size: '11' },
  big1: { id: 'big1', name: 'big.log', mimeType: 'text/plain', size: '9000000' },
  empty1: { id: 'empty1', name: 'empty.txt', mimeType: 'text/plain', size: '0' },
  png1: { id: 'png1', name: 'a.png', mimeType: 'image/png', size: '4' },
  pdf1: { id: 'pdf1', name: 'huge.pdf', mimeType: 'application/pdf', size: '50000000' },
};

/** Fake Google: token endpoint + Drive v3 (+ upload). Records every call. */
function fakeGoogle(overrides = {}) {
  const calls = [];
  let tokenCount = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    const body = init.body != null ? String(init.body) : '';
    calls.push({ method, url: u, headers: init.headers || {}, body });
    const reply = (status, payload, { bytes } = {}) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() {
        if (typeof payload === 'string') throw new Error('not json');
        return payload;
      },
      async text() {
        return typeof payload === 'string' ? payload : JSON.stringify(payload);
      },
      async arrayBuffer() {
        const b = bytes || Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload));
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      },
    });
    if (u.host === 'oauth2.googleapis.com') {
      if (overrides.tokenStatus) return reply(overrides.tokenStatus, { error: 'invalid_grant' });
      tokenCount += 1;
      return reply(200, { access_token: `at-${tokenCount}`, expires_in: 3600, token_type: 'Bearer' });
    }
    if (overrides.apiStatus) return reply(overrides.apiStatus, { error: { message: 'nope' } });
    const p = u.pathname;
    const q = u.searchParams;
    if (p === '/drive/v3/files' && method === 'GET') {
      return reply(200, {
        nextPageToken: 'np-2',
        files: [
          { ...FILES.doc1, webViewLink: 'https://docs.google.com/document/d/doc1' },
          { ...FILES.txt1 },
        ],
      });
    }
    if (p === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(body);
      return reply(200, { id: 'new-apps', name: meta.name, mimeType: meta.mimeType, webViewLink: 'https://x/new-apps' });
    }
    if (p === '/upload/drive/v3/files' && method === 'POST') {
      return reply(200, { id: 'new-up', name: 'up', mimeType: 'text/plain', webViewLink: 'https://x/new-up' });
    }
    if (p === '/drive/v3/about') {
      return reply(200, {
        user: { displayName: '홍길동', emailAddress: 'me@example.com', photoLink: 'https://p', permissionId: 'perm1' },
        storageQuota: { limit: '100', usage: '10' },
      });
    }
    const exp = p.match(/^\/drive\/v3\/files\/([^/]+)\/export$/);
    if (exp) {
      const mt = q.get('mimeType');
      if (mt === 'text/markdown') return reply(200, '# 회의록\n내용');
      if (mt === 'text/csv') return reply(200, 'a,b\n1,2');
      if (mt === 'text/plain') return reply(200, '슬라이드 텍스트');
      if (mt === 'image/png') return reply(200, '', { bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) });
      return reply(400, { error: { message: 'bad export' } });
    }
    const one = p.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (one) {
      const f = FILES[decodeURIComponent(one[1])];
      if (!f) return reply(404, { error: { message: 'File not found' } });
      if (q.get('alt') === 'media') {
        if (f.id === 'txt1') return reply(200, 'hello world');
        if (f.id === 'big1') return reply(206, 'x'.repeat(overrides.bigBytes || 100));
        if (f.id === 'png1') return reply(200, '', { bytes: Buffer.from([1, 2, 3, 4]) });
        return reply(200, 'zzz');
      }
      return reply(200, {
        ...f,
        webViewLink: `https://drive.google.com/file/d/${f.id}`,
        owners: [{ displayName: '홍길동', emailAddress: 'me@example.com' }],
        parents: ['root'],
      });
    }
    return reply(404, { error: { message: `unexpected ${p}` } });
  };
  return { fetchImpl, calls };
}

const last = (g) => g.calls[g.calls.length - 1];
const apiCalls = (g) => g.calls.filter((c) => c.url.host !== 'oauth2.googleapis.com');

async function testNormalize() {
  const n = normalizeDriveArgs(
    {
      fileId: { id: 'f1' },
      pageSize: { value: '5000' },
      query: { text: 'report' },
      name: { value: 'a.txt' },
      folder_id: 'fold1',
      mimeType: { type: 'text/csv' },
      content: { text: 'x' },
      timeZone: { timeZone: 'UTC' },
    },
    'Asia/Seoul',
  );
  assert.strictEqual(n.fileId, 'f1');
  assert.strictEqual(n.pageSize, 1000);
  assert.strictEqual(n.query, 'report');
  assert.strictEqual(n.name, 'a.txt');
  assert.strictEqual(n.folderId, 'fold1');
  assert.strictEqual(n.mimeType, 'text/csv');
  assert.strictEqual(n.content, 'x');
  assert.strictEqual(n.timeZone, 'UTC');

  // Aliases: file_id · maxResults (was silently ignored upstream) · q · bad zone → default.
  const m = normalizeDriveArgs({ file_id: 42, maxResults: '0', q: ['a', 'b'], timeZone: 'Mars/Base' }, 'Asia/Seoul');
  assert.strictEqual(m.fileId, '42');
  assert.strictEqual(m.pageSize, 1);
  assert.strictEqual(m.query, 'a b');
  assert.strictEqual(m.timeZone, 'Asia/Seoul');

  assert.strictEqual(escapeQueryValue("O'Neil\\x"), "O\\'Neil\\\\x");
  // Plain keywords become a name/fullText search (upstream sent them raw → Invalid Value).
  assert.strictEqual(
    buildSearchQuery("보고서 O'Neil"),
    "(name contains '보고서 O\\'Neil' or fullText contains '보고서 O\\'Neil') and trashed = false",
  );
  // *.ext — upstream used `fileExtension =`, which is not a Drive v3 query term.
  assert.strictEqual(buildSearchQuery('*.pdf'), "(name contains '.pdf') and trashed = false");
  // Drive query syntax passes through; trashed filter added unless given.
  assert.strictEqual(
    buildSearchQuery("name contains 'report' and mimeType = 'application/pdf'"),
    "(name contains 'report' and mimeType = 'application/pdf') and trashed = false",
  );
  assert.strictEqual(buildSearchQuery("'fold1' in parents"), "('fold1' in parents) and trashed = false");
  assert.strictEqual(buildSearchQuery('trashed = true'), 'trashed = true');
  assert.strictEqual(buildSearchQuery('sharedWithMe'), '(sharedWithMe) and trashed = false');
  assert.strictEqual(buildSearchQuery('   '), '');
}

async function testListSearch() {
  const g = fakeGoogle();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);

  const listed = await mcp.listTools();
  assert.strictEqual(listed.ok, true);
  assert.deepStrictEqual(listed.tools.map((t) => t.name).sort(), [
    'gdrive_create_file',
    'gdrive_get_current_time',
    'gdrive_get_file_info',
    'gdrive_get_user_info',
    'gdrive_list_files',
    'gdrive_read_file',
    'gdrive_search_files',
  ]);
  for (const t of listed.tools) assert.strictEqual(t.inputSchema.type, 'object');

  const ran = await mcp.runTool({ tool: 'gdrive_list_files', arguments: { pageSize: 5, orderBy: 'name' } });
  assert.strictEqual(ran.ok, true, JSON.stringify(ran));
  assert.strictEqual(ran.tool, 'gdrive_list_files');
  assert.strictEqual(ran.count, 2);
  assert.strictEqual(ran.next_page_token, 'np-2');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(ran.files[0])), {
    id: 'doc1',
    name: '회의록',
    mime_type: 'application/vnd.google-apps.document',
    modified_time: '2026-12-15T01:00:00.000Z',
    link: 'https://docs.google.com/document/d/doc1',
  });
  assert.strictEqual(ran.files[1].size, 11);

  const tokenCall = g.calls[0];
  assert.strictEqual(tokenCall.url.host, 'oauth2.googleapis.com');
  const form = new URLSearchParams(tokenCall.body);
  assert.strictEqual(form.get('grant_type'), 'refresh_token');
  assert.strictEqual(form.get('client_id'), 'cid-lab');
  assert.strictEqual(form.get('client_secret'), 'sec-lab');
  assert.strictEqual(form.get('refresh_token'), 'rt-lab');
  const listCall = g.calls[1];
  assert.strictEqual(listCall.url.host, 'www.googleapis.com');
  assert.strictEqual(listCall.headers.authorization, 'Bearer at-1');
  assert.strictEqual(listCall.url.searchParams.get('pageSize'), '5');
  assert.strictEqual(listCall.url.searchParams.get('orderBy'), 'name');
  assert.strictEqual(listCall.url.searchParams.get('q'), 'trashed = false');
  assert.match(listCall.url.searchParams.get('fields'), /nextPageToken/);

  // defaults: pageSize 10 · modifiedTime desc · pageToken pass-through.
  await mcp.runTool({ tool: 'gdrive_list_files', arguments: { pageToken: 'np-2' } });
  assert.strictEqual(last(g).url.searchParams.get('pageSize'), '10');
  assert.strictEqual(last(g).url.searchParams.get('orderBy'), 'modifiedTime desc');
  assert.strictEqual(last(g).url.searchParams.get('pageToken'), 'np-2');

  // custom fields → raw files (caller chose the shape).
  const custom = await mcp.runTool({ tool: 'gdrive_list_files', arguments: { fields: 'files(id,name)' } });
  assert.strictEqual(last(g).url.searchParams.get('fields'), 'files(id,name)');
  assert.strictEqual(custom.files[0].mimeType, 'application/vnd.google-apps.document');

  const found = await mcp.runTool({ tool: 'gdrive_search_files', arguments: { query: '*.txt', pageSize: 3 } });
  assert.strictEqual(found.ok, true, JSON.stringify(found));
  assert.strictEqual(found.tool, 'gdrive_search_files');
  assert.strictEqual(found.query, "(name contains '.txt') and trashed = false");
  assert.strictEqual(last(g).url.searchParams.get('q'), "(name contains '.txt') and trashed = false");
  assert.strictEqual(last(g).url.searchParams.get('pageSize'), '3');
  assert.strictEqual(found.count, 2);

  const noQuery = await mcp.runTool({ tool: 'gdrive_search_files', arguments: { query: ' ' } });
  assert.strictEqual(noQuery.error, 'query_required');

  // one token exchange for all of the above.
  assert.strictEqual(g.calls.filter((c) => c.url.host === 'oauth2.googleapis.com').length, 1);
}

async function testRead() {
  const g = fakeGoogle();
  const mcp = factory({ ...CFG, max_read_chars: 1000, max_binary_bytes: 16, fetchImpl: g.fetchImpl }, SECRETS);

  const doc = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'doc1' } });
  assert.strictEqual(doc.ok, true, JSON.stringify(doc));
  assert.strictEqual(doc.tool, 'gdrive_read_file');
  assert.strictEqual(doc.mime_type, 'text/markdown');
  assert.strictEqual(doc.encoding, 'utf-8');
  assert.strictEqual(doc.content, '# 회의록\n내용');
  assert.strictEqual(doc.truncated, false);
  assert.strictEqual(doc.file.name, '회의록');
  const metaCall = apiCalls(g)[0];
  assert.strictEqual(metaCall.url.pathname, '/drive/v3/files/doc1');
  assert.strictEqual(metaCall.url.searchParams.get('supportsAllDrives'), 'true');
  assert.strictEqual(last(g).url.pathname, '/drive/v3/files/doc1/export');
  assert.strictEqual(last(g).url.searchParams.get('mimeType'), 'text/markdown');

  const sheet = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'sheet1' } });
  assert.strictEqual(sheet.mime_type, 'text/csv');
  assert.strictEqual(sheet.content, 'a,b\n1,2');

  const slide = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'slide1' } });
  assert.strictEqual(slide.mime_type, 'text/plain');
  assert.strictEqual(slide.content, '슬라이드 텍스트');

  // drawing exports PNG → base64 (upstream decoded PNG bytes as text).
  const draw = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'draw1' } });
  assert.strictEqual(draw.mime_type, 'image/png');
  assert.strictEqual(draw.encoding, 'base64');
  assert.strictEqual(draw.content, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'));

  const folder = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'folder1' } });
  assert.strictEqual(folder.ok, false);
  assert.strictEqual(folder.error, 'unsupported_mime_type');
  assert.strictEqual(folder.mime_type, 'application/vnd.google-apps.folder');

  const txt = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'txt1' } });
  assert.strictEqual(txt.content, 'hello world');
  assert.strictEqual(txt.encoding, 'utf-8');
  assert.strictEqual(txt.truncated, false);
  assert.strictEqual(last(g).url.searchParams.get('alt'), 'media');
  assert.strictEqual(last(g).headers.range, undefined);

  // large text file: Range-limited download + truncation.
  const big = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'big1' } });
  assert.strictEqual(big.ok, true, JSON.stringify(big));
  assert.strictEqual(last(g).headers.range, 'bytes=0-3999');
  assert.strictEqual(big.truncated, true);
  assert.strictEqual(big.content.length, 100);
  const big2 = await factory(
    { ...CFG, max_read_chars: 1000, fetchImpl: fakeGoogle({ bigBytes: 4000 }).fetchImpl },
    SECRETS,
  ).runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'big1' } });
  assert.strictEqual(big2.content.length, 1000);
  assert.strictEqual(big2.truncated, true);

  const empty = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'empty1' } });
  assert.strictEqual(empty.content, '');
  assert.strictEqual(last(g).url.searchParams.get('alt'), null, 'empty file is not downloaded');

  const png = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'png1' } });
  assert.strictEqual(png.encoding, 'base64');
  assert.strictEqual(png.content, Buffer.from([1, 2, 3, 4]).toString('base64'));

  // binary over max_binary_bytes: metadata only, no download.
  const before = g.calls.length;
  const pdf = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'pdf1' } });
  assert.strictEqual(pdf.ok, true);
  assert.strictEqual(pdf.content, null);
  assert.strictEqual(pdf.reason, 'binary_too_large');
  assert.strictEqual(g.calls.length, before + 1);

  const noId = await mcp.runTool({ tool: 'gdrive_read_file', arguments: {} });
  assert.strictEqual(noId.error, 'file_id_required');

  const missing = await mcp.runTool({ tool: 'gdrive_read_file', arguments: { fileId: 'nope' } });
  assert.strictEqual(missing.error, 'upstream_error');
  assert.strictEqual(missing.status, 404);
  assert.strictEqual(missing.message, 'File not found');
}

async function testInfoUserCreate() {
  const g = fakeGoogle();
  const mcp = factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS);

  const info = await mcp.runTool({ tool: 'gdrive_get_file_info', arguments: { fileId: 'txt1' } });
  assert.strictEqual(info.ok, true, JSON.stringify(info));
  assert.strictEqual(info.tool, 'gdrive_get_file_info');
  assert.strictEqual(info.file.id, 'txt1');
  assert.strictEqual(info.file.size, 11);
  assert.deepStrictEqual(info.file.parents, ['root']);
  assert.deepStrictEqual(info.file.owners, [{ name: '홍길동', email: 'me@example.com' }]);
  assert.strictEqual(info.file.link, 'https://drive.google.com/file/d/txt1');
  assert.notStrictEqual(last(g).url.searchParams.get('fields'), '*');

  const raw = await mcp.runTool({ tool: 'gdrive_get_file_info', arguments: { fileId: 'txt1', fields: 'id,name' } });
  assert.strictEqual(last(g).url.searchParams.get('fields'), 'id,name');
  assert.strictEqual(raw.file.mimeType, 'text/plain');

  const me = await mcp.runTool({ tool: 'gdrive_get_user_info', arguments: {} });
  assert.strictEqual(me.ok, true);
  assert.strictEqual(me.email, 'me@example.com');
  assert.strictEqual(me.name, '홍길동');
  assert.deepStrictEqual(me.storage, { limit: 100, usage: 10 });
  assert.strictEqual(last(g).url.pathname, '/drive/v3/about');

  // plain file → multipart upload.
  const up = await mcp.runTool({
    tool: 'gdrive_create_file',
    arguments: { name: '메모.txt', content: '안녕', folderId: 'fold1' },
  });
  assert.strictEqual(up.ok, true, JSON.stringify(up));
  assert.strictEqual(up.tool, 'gdrive_create_file');
  assert.strictEqual(up.file.id, 'new-up');
  const upCall = last(g);
  assert.strictEqual(upCall.method, 'POST');
  assert.strictEqual(upCall.url.pathname, '/upload/drive/v3/files');
  assert.strictEqual(upCall.url.searchParams.get('uploadType'), 'multipart');
  const boundary = /boundary=(\S+)/.exec(upCall.headers['content-type'])[1];
  assert.match(upCall.headers['content-type'], /^multipart\/related; boundary=/);
  const parts = upCall.body.split(`--${boundary}`);
  assert.strictEqual(parts.length, 4); // '', meta, media, '--\r\n'
  const metaJson = JSON.parse(parts[1].split('\r\n\r\n')[1]);
  assert.deepStrictEqual(metaJson, { name: '메모.txt', parents: ['fold1'] });
  assert.match(parts[2], /Content-Type: text\/plain/);
  assert.strictEqual(parts[2].split('\r\n\r\n')[1], '안녕\r\n');

  // Google Doc without content → metadata-only create.
  const apps = await mcp.runTool({
    tool: 'gdrive_create_file',
    arguments: { name: '새 문서', mimeType: 'application/vnd.google-apps.document' },
  });
  assert.strictEqual(apps.ok, true);
  assert.strictEqual(apps.file.id, 'new-apps');
  assert.strictEqual(last(g).url.pathname, '/drive/v3/files');
  assert.deepStrictEqual(JSON.parse(last(g).body), { name: '새 문서', mimeType: 'application/vnd.google-apps.document' });

  // Google Sheet with content → upload CSV with conversion (upstream dropped the content).
  const sheet = await mcp.runTool({
    tool: 'gdrive_create_file',
    arguments: { name: '표', mimeType: 'application/vnd.google-apps.spreadsheet', content: 'a,b\n1,2' },
  });
  assert.strictEqual(sheet.ok, true);
  assert.strictEqual(last(g).url.pathname, '/upload/drive/v3/files');
  assert.match(last(g).body, /Content-Type: text\/csv/);
  assert.match(last(g).body, /"mimeType":"application\/vnd.google-apps.spreadsheet"/);

  // Slides can't import text: created empty, content reported as ignored.
  const slides = await mcp.runTool({
    tool: 'gdrive_create_file',
    arguments: { name: '발표', mimeType: 'application/vnd.google-apps.presentation', content: 'x' },
  });
  assert.strictEqual(slides.content_ignored, true);
  assert.strictEqual(last(g).url.pathname, '/drive/v3/files');

  const noName = await mcp.runTool({ tool: 'gdrive_create_file', arguments: { content: 'x' } });
  assert.strictEqual(noName.error, 'name_required');
  const noContent = await mcp.runTool({ tool: 'gdrive_create_file', arguments: { name: 'a.txt' } });
  assert.strictEqual(noContent.error, 'content_required');
  // empty string is valid content.
  const emptyContent = await mcp.runTool({ tool: 'gdrive_create_file', arguments: { name: 'a.txt', content: '' } });
  assert.strictEqual(emptyContent.ok, true);

  // current time needs no credentials.
  const now = await factory({}, null).runTool({ tool: 'gdrive_get_current_time', arguments: { timeZone: 'UTC' } });
  assert.strictEqual(now.ok, true);
  assert.strictEqual(now.tool, 'gdrive_get_current_time');
  assert.strictEqual(now.time_zone, 'UTC');
  assert.match(now.iso, /Z$/);
  const dflt = await factory(CFG, null).runTool({ tool: 'gdrive_get_current_time', arguments: {} });
  assert.strictEqual(dflt.time_zone, 'Asia/Seoul');
}

async function testErrors() {
  const g = fakeGoogle();
  // ctx.input is accepted as an alias of ctx.arguments.
  const viaInput = await factory({ ...CFG, fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gdrive_read_file',
    input: { fileId: 'txt1' },
  });
  assert.strictEqual(viaInput.ok, true, JSON.stringify(viaInput));

  const noSecrets = await factory({ ...CFG, fetchImpl: g.fetchImpl }, null).runTool({
    tool: 'gdrive_list_files',
    arguments: {},
  });
  assert.strictEqual(noSecrets.ok, false);
  assert.strictEqual(noSecrets.error, 'secrets_unresolved');
  assert.deepStrictEqual(noSecrets.missing, ['client_secret', 'refresh_token']);

  const noClientId = await factory({ fetchImpl: g.fetchImpl }, SECRETS).runTool({
    tool: 'gdrive_list_files',
    arguments: {},
  });
  assert.deepStrictEqual(noClientId.missing, ['client_id']);

  const badGrant = fakeGoogle({ tokenStatus: 400 });
  const authFail = await factory({ ...CFG, fetchImpl: badGrant.fetchImpl }, SECRETS).runTool({
    tool: 'gdrive_list_files',
    arguments: {},
  });
  assert.strictEqual(authFail.ok, false);
  assert.strictEqual(authFail.error, 'google_auth_failed');
  assert.strictEqual(authFail.reason, 'invalid_grant');
  const leak = JSON.stringify(authFail);
  assert.ok(!leak.includes('rt-lab') && !leak.includes('sec-lab'), 'secrets must not leak into errors');

  const apiDown = fakeGoogle({ apiStatus: 403 });
  const upstream = await factory({ ...CFG, fetchImpl: apiDown.fetchImpl }, SECRETS).runTool({
    tool: 'gdrive_search_files',
    arguments: { query: 'report' },
  });
  assert.strictEqual(upstream.error, 'upstream_error');
  assert.strictEqual(upstream.status, 403);
  assert.strictEqual(upstream.message, 'nope');
  assert.ok(!JSON.stringify(upstream).includes('at-1'), 'access token must not leak');

  const netDown = await factory(
    {
      ...CFG,
      fetchImpl: async (u) => {
        if (String(u).includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'at', expires_in: 60 * 60 }) };
        throw new Error('ECONNRESET');
      },
    },
    SECRETS,
  ).runTool({ tool: 'gdrive_get_user_info', arguments: {} });
  assert.strictEqual(netDown.error, 'upstream_error');
  assert.strictEqual(netDown.status, 0);

  const unknown = await factory(CFG, SECRETS).runTool({ tool: 'nope', arguments: {} });
  assert.strictEqual(unknown.error, 'unknown_tool');
}

async function main() {
  await testNormalize();
  await testListSearch();
  await testRead();
  await testInfoUserCreate();
  await testErrors();
  console.log('mcp_connectors/gdrive selftest: PASS');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
