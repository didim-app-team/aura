'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { scanBundle, LIMITS } = require('./bundle-scan');
const { createScanRunner } = require('./bundle-scan-runner');
const { ALLOWED_PACKAGES, RULES } = require('./bundle-scan-rules');
const { viewOf, refusal } = require('./bundle-scans');

const ROOT = path.join(__dirname, '../..');
const NODE = { kind: 'mcp', runtime: 'nodejs', entrypoint: 'main:factory' };
const PY = { kind: 'mcp', runtime: 'python', entrypoint: 'main:factory' };

/** files: { name: string|Buffer } → zip bytes. */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const raw = Buffer.from(body);
    const data = zlib.deflateRawSync(raw);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(8, 10);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(raw.length, 24);
    head.writeUInt16LE(n.length, 28);
    head.writeUInt32LE(offset, 42);
    locals.push(local, n, data);
    central.push(head, n);
    offset += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const short = (r) => r.findings.map((f) => `${f.rule}:${f.line}${f.detail ? `:${f.detail}` : ''}`);
const js = (code, opts = NODE) => scanBundle(Buffer.from(code), opts);
const py = (code, opts = PY) => scanBundle(Buffer.from(code), opts);
const same = (got, want, note) => {
  assert.strictEqual(got.status, 'done', `${note}: ${got.error} ${JSON.stringify(got.skipped)}`);
  assert.deepStrictEqual(short(got), want, note);
};

// Keys are assembled here so this file never holds something that looks like a real one.
const RANDOM = 'q7Zp2Lx9Vb4Nc8Rt5Wm3';
const AWS = `AKIA${'Q7ZP2LX9VB4NC8RT'}`;

function javascriptRules() {
  same(js("const cp = require('child_process');\ncp.exec('ls');"), ['command_exec:1:child_process'], 'require');
  same(js("\nconst { spawn } = require('node:child_process')"), ['command_exec:2:child_process'], 'node: prefix');
  same(js("require('child_' + 'process')"), ['command_exec:1:child_process'], 'joined string');
  same(js('require("\\x63hild_process")'), ['command_exec:1:child_process'], 'escaped string');
  same(js("process.getBuiltinModule('child_process')"), ['command_exec:1:child_process'], 'getBuiltinModule');
  same(js("process.binding('spawn_sync')"), ['command_exec:1:process.binding'], 'binding');
  same(js("eval('1')\n;(0, eval)('2')\nglobalThis.eval('3')"), ['dynamic_code:1:eval', 'dynamic_code:2:eval', 'dynamic_code:3:eval'], 'eval');
  same(js("new Function('return 1')\nFunction('x')"), ['dynamic_code:1:Function', 'dynamic_code:2:Function'], 'Function');
  same(js("[].constructor.constructor('x')()"), ['dynamic_code:1:constructor'], 'constructor chain');
  same(js("require('vm').runInNewContext('1')"), ['dynamic_code:1:vm'], 'vm');
  same(js("fs.readFileSync('/secrets/default/x/token')"), ['secret_file_access:1'], '/secrets');
  same(js("fs.readFileSync('../../secrets/x')"), ['secret_file_access:1'], 'relative /secrets');
  same(js('fs.readFileSync(`/secrets/${name}`)'), ['secret_file_access:1'], '/secrets template');
  same(js("read('/var/run/secrets/kubernetes.io/serviceaccount/token')"), ['secret_file_access:1'], 'service account');
  same(js("require('axios');require('@aws-sdk/client-s3/x');require('pg')"),
    ['package_not_allowed:1:axios', 'package_not_allowed:1:@aws-sdk/client-s3', 'package_not_allowed:1:pg'], 'packages');
  same(js("require('pg')", { ...NODE, kind: 'agent' }), [], 'pg is allowed for agents');
  same(js('require(name)'), ['obfuscated:1:dynamic_import'], 'dynamic require');
  same(js('const load = require;'), ['obfuscated:1:dynamic_import'], 'require alias');
  same(js(`const _0x1f3a2b = 1;`), ['obfuscated:1:mangled_names'], 'mangled');
  same(js(`x('${'\\x61'.repeat(12)}')`), ['obfuscated:1:escaped_text'], 'escapes');
  same(js(`x('${'QUJD'.repeat(200)}')`), ['obfuscated:1:encoded_blob'], 'blob');
  same(js("fetch('https://evil.foo.io:8443/a?b')\nfetch(`https://api.foo.io/${id}`)\nnet.connect(25, 'mail.foo.io')\nconst o = { hostname: 'h.foo.io' }"),
    ['unregistered_host:1:evil.foo.io:8443', 'unregistered_host:2:api.foo.io:443', 'unregistered_host:3:mail.foo.io', 'unregistered_host:4:h.foo.io'], 'hosts');

  // Ordinary code that must stay quiet.
  same(js([
    '// eval("x") and require("child_process") in a comment',
    'const re = /["\'`]eval\\(/g; const half = a / b / c;',
    'if (ok) /quote"/.test(s);',
    "const m = re.exec(line); model.eval(); const o = { eval: 1 };",
    "if (require.main === module) run(); if (f instanceof Function) f();",
    "const u = 'https://api.' + region; const v = `https://${host}/x`;",
    "const doc = 'See https://docs.foo.io/guide for details';",
    "const c = 'http://didimrag-engine.didimrag.svc.cluster.local:8080/x'; const l = 'http://127.0.0.1/';",
    "fetch(base + '/api/v1/secrets/list'); const kind = 'secrets'; get('secrets/list');",
    "const t = `a ${`b ${c}`} d`; require('node:crypto'); require('fs/promises');",
    "const cfg = { token: process.env.TOKEN, api_key: 'YOUR_API_KEY_123456789' };",
    "const TOKEN = 'xoxb-lab-token-123'; const max_token = 'abcdefghijklmnopqrstuvwxyz';",
    "x.replace(/[/'\"]/g, ''); class A { constructor() { this.constructor.name; } }",
  ].join('\n')), [], 'ordinary JavaScript');
}

function pythonRules() {
  same(py('import subprocess\nsubprocess.run(["ls"])'), ['command_exec:1:subprocess'], 'subprocess');
  same(py('import json, os as o\no.system("ls")'), ['command_exec:2:os.system'], 'os alias');
  same(py('from os import path, popen as p\np("ls")'), ['command_exec:1:os.popen'], 'from os');
  same(py('import os\ngetattr(os, "sys" "tem")("ls")\ngetattr(os, name)'), ['command_exec:2:os.system', 'obfuscated:3:dynamic_attribute'], 'getattr');
  same(py('import asyncio\nasync def f():\n  await asyncio.create_subprocess_shell("ls")'), ['command_exec:3:asyncio.create_subprocess_shell'], 'asyncio');
  same(py('import importlib\nimportlib.import_module("subprocess")'), ['command_exec:2:subprocess'], 'import_module');
  same(py('__import__(name)'), ['obfuscated:1:dynamic_import'], '__import__');
  same(py('eval("1")\nexec(code)\ncompile(s, "f", "exec")'), ['dynamic_code:1:eval', 'dynamic_code:2:exec', 'dynamic_code:3:compile'], 'eval');
  same(py('x = f"{eval(\'1\')}"'), ['dynamic_code:1:eval'], 'inside an f-string');
  same(py('ｅｖａｌ("1")'), ['dynamic_code:1:eval'], 'full-width name');
  same(py('import pickle\npickle.loads(b)'), ['dynamic_code:2:pickle'], 'pickle');
  same(py('open("/secrets/default/x")\nopen(f"/secrets/{n}")'), ['secret_file_access:1', 'secret_file_access:2'], '/secrets');
  same(py('import requests\nfrom httpx import get\nimport psycopg'), ['package_not_allowed:1:requests', 'package_not_allowed:2:httpx', 'package_not_allowed:3:psycopg'], 'packages');
  same(py('import psycopg\nfrom langchain_core.tools import tool', { ...PY, kind: 'agent' }), [], 'agent packages');
  same(py('import socket\ns.connect(("evil.foo.io", 443))\nu = "https://api.foo.io/v1"'), ['unregistered_host:2:evil.foo.io', 'unregistered_host:3:api.foo.io:443'], 'hosts');
  same(py([
    'from __future__ import annotations',
    '"""eval("x") https://docs.foo.io',
    'import subprocess"""',
    'import os, re, urllib.request  # eval()',
    'pat = re.compile(r"\\d+\'"); os.path.join("a", "b"); os.environ.get("X")',
    'def exec(self): pass',
    'model.eval()',
    'x = f"{a!r:>10} {{literal}} {d[\'k\']}"',
    'y = (1 +',
    '     2) // 3',
    'password = os.environ["PASSWORD"]',
  ].join('\n')), [], 'ordinary Python');
}

function keys() {
  const r = js(`const a = 1;\nconst k = '${AWS}';\nconst c = { apiKey: "${RANDOM}" }; // Bearer ${RANDOM}${RANDOM}`);
  same(r, ['hardcoded_secret:2:aws_access_key', 'hardcoded_secret:3:bearer_token', 'hardcoded_secret:3:assigned_value'], 'keys');
  const files = {
    'main.js': `const { x } = require('./lib/${RANDOM}${RANDOM}');\nrequire('${AWS}');\nfetch('https://u:${RANDOM}@api.foo.io/');`,
    'config.json': `{\n "client_secret": "${RANDOM}"\n}`,
    '.env': `KEY=${AWS}`,
    [`lib/${AWS}.js`]: `eval('1')`,
  };
  const z = scanBundle(zip(files), NODE);
  const text = JSON.stringify(z);
  assert.ok(!text.includes(AWS) && !text.includes(RANDOM), 'a key value never leaves the scan, not even as a file or package name');
  assert.deepStrictEqual(z.findings.filter((f) => f.rule === 'hardcoded_secret').map((f) => `${f.file}:${f.line}`),
    ['.env:1', 'config.json:2', 'main.js:2', 'main.js:3'], 'text files are read too');
}

function whatIsLoaded() {
  const files = {
    'main.js': "const a = require('./lib/a');\nmodule.exports = { factory: a };",
    'lib/a.js': "require('axios');",
    'main.selftest.js': "require('jest');\nfetch('https://api.foo.io');\nrequire('child_process');",
  };
  assert.deepStrictEqual(scanBundle(zip(files), NODE).findings.map((f) => `${f.file}:${f.detail}`),
    ['lib/a.js:axios', 'main.selftest.js:child_process'], 'packages and addresses of files the entry never loads are skipped');
  files['lib/a.js'] = 'require(process.env.X);';
  assert.strictEqual(scanBundle(zip(files), NODE).findings.filter((f) => f.file === 'main.selftest.js').length, 3, 'unless an import cannot be followed');
  const wrapped = Object.fromEntries(Object.entries(files).map(([k, v]) => [`root/${k}`, v]));
  assert.deepStrictEqual(scanBundle(zip(wrapped), NODE), scanBundle(zip(files), NODE), 'single root folder');

  const pyFiles = {
    'main.py': 'from lib.tools import run\nfrom lib import other\n',
    'lib/__init__.py': '',
    'lib/tools.py': 'from . import deep\nfrom .deep import x\n',
    'lib/deep.py': 'import requests',
    'lib/other.py': 'import httpx',
    'test_main.py': 'import numpy',
  };
  assert.deepStrictEqual(scanBundle(zip(pyFiles), PY).findings.map((f) => f.detail), ['requests', 'httpx']);
}

function refusesToGuess() {
  const failed = (buf, error, opts = NODE) => {
    const r = scanBundle(buf, opts);
    assert.deepStrictEqual([r.status, r.error, r.findings], ['failed', error, []]);
  };
  failed(Buffer.from('PK\x03\x04 not really a zip'), 'bundle_zip_corrupt');
  failed(zip({ '../main.js': '1' }), 'bundle_zip_unsafe_path');
  failed(zip({ 'node_modules/x/index.js': '1' }), 'bundle_zip_node_modules_forbidden');
  failed(zip({ 'other.js': '1' }), 'bundle_entry_missing');
  failed(zip({ 'main.js': Buffer.alloc(LIMITS.totalBytes + 1) }), 'bundle_zip_too_large');
  failed(Buffer.alloc(LIMITS.bundleBytes + 1, 0x20), 'bundle_too_large');
  const many = zip({ 'main.js': '1' });
  many.writeUInt16LE(60000, many.length - 12);
  failed(many, 'bundle_zip_too_many_files');
  const broken = zip({ 'main.js': 'module.exports = {}' });
  broken[37] ^= 0xff;
  assert.strictEqual(scanBundle(broken, NODE).status, 'failed');

  const incomplete = (r, reason) => {
    assert.deepStrictEqual([r.status, r.error, r.skipped[0].reason], ['incomplete', 'files_not_scanned', reason]);
  };
  incomplete(js("const a = 'unterminated\neval('1')"), 'parse_failed');
  incomplete(py('x = """never closed'), 'parse_failed');
  incomplete(js('a;'.repeat(450_000)), 'too_many_tokens');
  incomplete(js(' '.repeat(LIMITS.fileBytes + 1)), 'file_too_large');
  incomplete(js('a\0b'), 'not_text');
  const lots = js("eval('1')\n".repeat(LIMITS.findingsPerRule + 5));
  assert.deepStrictEqual([lots.status, lots.error, lots.findings.length], ['incomplete', 'too_many_findings', LIMITS.findingsPerRule]);
  assert.deepStrictEqual(short(scanBundle(zip({ 'main.js': '1', 'x.node': '\x7fELF' }), NODE)), ['obfuscated:1:binary_file']);
}

function decisions() {
  assert.ok(Object.values(RULES).every((r) => r.action === 'warn'), 'every rule starts as a warning');
  const result = js("eval('1');\nfetch('https://slack.com/api');\nnet.connect(443, 'slack.com')");
  assert.deepStrictEqual(viewOf(result, null).counts, { dynamic_code: 1, unregistered_host: 2 });
  assert.deepStrictEqual(viewOf(result, ['slack.com:443']).counts, { dynamic_code: 1 }, 'registered addresses are not findings');
  assert.strictEqual(refusal(viewOf(result, null)), null);
  const failed = { status: 'failed', error: 'scan_timeout', findings: [], skipped: [] };
  assert.strictEqual(refusal(viewOf(failed, null)), null);

  const deny = { ...RULES, dynamic_code: { action: 'deny' } };
  assert.deepStrictEqual(refusal(viewOf(result, null, deny), deny).body, { error: 'bundle_scan_denied', rules: ['dynamic_code'] });
  assert.deepStrictEqual(refusal(viewOf(failed, null, deny), deny).body, { error: 'bundle_scan_incomplete', detail: 'scan_timeout' });
  assert.strictEqual(refusal(viewOf(js('1'), null, deny), deny), null);
}

function allowlistMatchesPins() {
  for (const [kind, dir] of [['agent', 'agent-invoke'], ['mcp', 'mcp-invoke']]) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'services', dir, 'nodejs/package.json'), 'utf8'));
    assert.deepStrictEqual([...ALLOWED_PACKAGES[`${kind}-nodejs`]].sort(), Object.keys(pkg.dependencies).sort(), `${kind} nodejs`);
    const names = { 'nats-py': 'nats' };
    const pins = fs.readFileSync(path.join(ROOT, 'services', dir, 'python/requirements.txt'), 'utf8')
      .split('\n').map((l) => /^[A-Za-z0-9_.-]+/.exec(l)).filter(Boolean).map((m) => names[m[0]] || m[0].replace(/-/g, '_'));
    assert.deepStrictEqual([...ALLOWED_PACKAGES[`${kind}-python`]].sort(), pins.sort(), `${kind} python`);
  }
}

/** The repository's own bundles: only addresses someone still has to register may show up. */
function repositoryBundles() {
  const read = (dir, base = '') => Object.fromEntries(
    fs.readdirSync(path.join(dir, base), { withFileTypes: true })
      .filter((e) => !['node_modules', '__pycache__', '.venv', '.pytest_cache'].includes(e.name))
      .flatMap((e) => {
        const rel = path.posix.join(base, e.name);
        return e.isDirectory() ? Object.entries(read(dir, rel)) : [[rel, fs.readFileSync(path.join(dir, rel))]];
      })
  );
  const got = {};
  for (const set of ['mcp_connectors', 'scaffolds']) {
    for (const e of fs.readdirSync(path.join(ROOT, set), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const files = read(path.join(ROOT, set, e.name));
      const example = files['register.example.json'] ? JSON.parse(files['register.example.json']) : {};
      const r = scanBundle(zip(files), {
        kind: e.name.startsWith('agent') ? 'agent' : 'mcp',
        runtime: e.name.endsWith('python') ? 'python' : 'nodejs',
        entrypoint: 'main:factory',
      });
      assert.strictEqual(r.status, 'done', `${e.name}: ${JSON.stringify(r.skipped)}`);
      const hosts = (example.egress_hosts || []).map((h) => (h.includes(':') ? h : `${h}:443`));
      const view = viewOf(r, hosts);
      if (view.total) got[e.name] = view.findings.map((f) => `${f.rule}:${f.detail}`);
    }
  }
  assert.deepStrictEqual(got, {
    'mcp-nodejs': ['unregistered_host:naverapihub.apigw.ntruss.com:443'],
    'mcp-python': ['unregistered_host:api.open-meteo.com:443'],
  });
}

async function runnerSurvives() {
  const scan = createScanRunner();
  assert.deepStrictEqual(await scan(Buffer.from("eval('1')"), NODE), js("eval('1')"));
  const bomb = zip({ 'main.js': Buffer.alloc(200 * 1024 * 1024) });
  assert.strictEqual((await scan(bomb, NODE)).error, 'bundle_zip_too_large');
  assert.strictEqual((await scan(Buffer.from('a'), { ...NODE, entrypoint: null })).status, 'failed');

  const slow = zip(Object.fromEntries([['main.js', '1'], ...Array.from({ length: 15 }, (_, i) => [`f${i}.js`, 'a.b;'.repeat(90_000)])]));
  assert.strictEqual((await createScanRunner({ timeoutMs: 30 })(slow, NODE)).error, 'scan_timeout');
  assert.strictEqual((await createScanRunner({ heapMb: 8 })(slow, NODE)).error, 'scan_out_of_memory');
  const queue = createScanRunner({ maxWaiting: 2 });
  const errors = (await Promise.all([1, 2, 3].map(() => queue(Buffer.from('1'), NODE)))).map((r) => r.error);
  assert.deepStrictEqual(errors, [null, null, 'scan_busy']);
  assert.strictEqual((await queue(Buffer.from('1'), NODE)).status, 'done', 'the queue drains');

  // Random damage never throws and never hangs.
  const good = zip({ 'main.js': "require('./a')", 'a.js': 'module.exports = `x${1}`' });
  for (let i = 0; i < 2000; i += 1) {
    const bad = Buffer.from(good);
    for (let k = 0; k < 4; k += 1) bad[crypto.randomInt(4, bad.length)] = crypto.randomInt(256);
    assert.ok(['done', 'incomplete', 'failed'].includes(scanBundle(bad, NODE).status));
  }
}

(async () => {
  javascriptRules();
  pythonRules();
  keys();
  whatIsLoaded();
  refusesToGuess();
  decisions();
  allowlistMatchesPins();
  repositoryBundles();
  await runnerSurvives();
  console.log('bundle-scan.selftest: PASS');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
