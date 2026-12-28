'use strict';
// Runs the real script against a fake control-admin and object store: a registered version is never uploaded again.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { validateInputs, validateAdminValues, assertInputCapabilities } = require('../../services/control/inputs-schema');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-'));
fs.copyFileSync(
  path.join(__dirname, '../../scaffolds/mcp-nodejs/config.schema.json'),
  path.join(dir, 'mcp-nodejs.schema.json')
);
for (const z of ['mcp-nodejs.zip', 'mcp-python.zip']) fs.writeFileSync(path.join(dir, z), `content of ${z}`);
const sum = (b) => 'sha256:' + crypto.createHash('sha256').update(b).digest('hex');

const sources = [];
const files = new Map();
let raceOn = null; // name registered by someone else between the lookup and our POST
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c)).on('end', () => {
    const raw = Buffer.concat(chunks);
    const send = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const [p, base] = [req.url, `http://127.0.0.1:${server.address().port}`];
    if (p.startsWith('/store/')) { files.set(p.slice(7), raw); return send(200, {}); }
    const body = raw.length ? JSON.parse(raw) : {};
    if (p === '/healthz' || p === '/v1/tenants') return send(200, {});
    if (p === '/v1/bundles/presign') {
      const key = `${body.kind}/${body.name}/${body.version}`;
      return send(200, { upload_url: `${base}/store/${key}`, bundle_uri: `s3://aura-content/${key}` });
    }
    if (p === '/v1/sources') {
      const same = (s) => s.kind === body.kind && s.name === body.name && s.version === body.version;
      if (sources.some(same) || raceOn === body.name) return send(409, { error: 'version_exists' });
      const row = { ...body, id: String(sources.length + 1), status: 'pending' };
      sources.push(row);
      return send(201, { source: row });
    }
    const act = p.match(/^\/v1\/sources\/(\d+)\/activate$/);
    if (act) { sources[act[1] - 1].status = 'active'; return send(200, {}); }
    const list = p.match(/^\/v1\/sources\/([^/]+)\/([^/]+)$/);
    if (list) return send(200, { sources: sources.filter((s) => s.kind === list[1] && s.name === list[2]) });
    return send(404, { error: 'not_found' });
  });
});

const run = (version) => new Promise((done) => {
  const child = spawn(process.execPath, [path.join(__dirname, 'register-scaffold-bundles.js')], {
    env: { ...process.env, ADMIN_BASE: `http://127.0.0.1:${server.address().port}`, BEARER: 'x', TENANT_ID: 't', BUNDLE_DIR: dir, SCAFFOLD_VERSION: version },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  child.on('close', (code) => done({ code, out }));
});

server.listen(0, '127.0.0.1', async () => {
  const stored = () => sum(files.get('mcp/weather/1'));
  const registered = () => sources.find((s) => s.name === 'weather' && s.version === '1').checksum;

  let r = await run('1');
  assert.strictEqual(r.code, 0, r.out);
  assert.strictEqual(sources.length, 4);
  assert.strictEqual(stored(), registered());

  // naver-search carries its input items and the shared Secret; control-admin accepts them.
  const naver = sources.find((s) => s.name === 'naver-search');
  const inputs = validateInputs(naver.inputs);
  assertInputCapabilities(inputs, naver.secret_refs, 'mcp', 'nodejs');
  validateAdminValues(inputs, naver.config, naver.secret_refs);
  assert.deepStrictEqual(naver.secret_refs, {
    client_id: 'k8s:secret/aura-naver-search#client_id',
    client_secret: 'k8s:secret/aura-naver-search#client_secret',
  });
  assert.deepStrictEqual(naver.egress_hosts, ['naverapihub.apigw.ntruss.com:443']);

  // Same content again: nothing is uploaded.
  files.clear();
  r = await run('1');
  assert.strictEqual(r.code, 0, r.out);
  assert.match(r.out, /REGISTER_PASS/);
  assert.strictEqual(files.size, 0);

  // Other content under the same version: refused, and the message says what to do.
  fs.writeFileSync(path.join(dir, 'mcp-python.zip'), 'changed');
  r = await run('1');
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /mcp\/weather@1 is registered with other content[\s\S]*SCAFFOLD_VERSION=/);
  assert.doesNotMatch(r.out, /REGISTER_PASS/);
  assert.strictEqual(files.size, 0);

  // As a new version it goes in, and the agents use that version.
  r = await run('2');
  assert.strictEqual(r.code, 0, r.out);
  const agent = sources.find((s) => s.name === 'research-agent' && s.version === '2-nodejs');
  assert.deepStrictEqual(agent.config.tools.map((t) => t.version), ['2', '2']);

  // Registered by someone else after the lookup: not a success.
  raceOn = 'weather';
  r = await run('3');
  assert.strictEqual(r.code, 1);
  assert.match(r.out, /create 409/);

  server.close();
  fs.rmSync(dir, { recursive: true });
  console.log('register-scaffold-bundles.selftest: PASS');
});
