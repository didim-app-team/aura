'use strict';

/**
 * Static scan of one bundle (deploy/docs/bundle-static-scan.md). Reads the code, never runs it.
 * Findings carry a rule, a file, a line and a short fixed detail — never source text or key values.
 * Call it through bundle-scan-runner.js: a hostile bundle may use all the time or memory it gets.
 */

const path = require('path');
const { builtinModules } = require('module');
const { isZip, unzipToMap, splitEntrypoint, resolveEntryFile } = require('../object-store/bundle-zip');
const { normalizeEgressHost } = require('./egress-hosts');
const { lexJs, lexPython } = require('./bundle-scan-lex');
const { ALLOWED_PACKAGES, PYTHON_STDLIB } = require('./bundle-scan-rules');

const LIMITS = Object.freeze({
  bundleBytes: 8 * 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
  files: 1000,
  fileBytes: 1024 * 1024,
  findingsPerRule: 50,
});

const JS_EXT = new Set(['.js', '.cjs', '.mjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const PY_EXT = new Set(['.py', '.pyw', '.pyi']);
const BINARY_EXT = new Set(['.node', '.so', '.dylib', '.dll', '.exe', '.wasm', '.pyd', '.pyc', '.pyo', '.whl', '.jar', '.zip', '.gz', '.tgz']);
const NODE_BUILTINS = new Set(builtinModules.map((m) => m.split('/')[0]));

const JS_MODULE_RULES = {
  child_process: 'command_exec',
  cluster: 'command_exec',
  vm: 'dynamic_code',
  worker_threads: 'dynamic_code',
  inspector: 'dynamic_code',
};
const PY_EXEC_MODULES = new Set(['subprocess', 'pty', 'ctypes', 'multiprocessing']);
const PY_OS_EXEC = /^(system|popen|fork|forkpty|startfile|posix_spawnp?|exec[lv]p?e?|spawn[lv]p?e?)$/;

const KEY_PATTERNS = [
  ['private_key', /-----BEGIN (?:[A-Z]{1,12} ){0,3}PRIVATE KEY-----/],
  ['aws_access_key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['github_token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40})/],
  ['slack_token', /\bxox[abeoprs]-[0-9]{6,}-[A-Za-z0-9-]{10,}/],
  ['google_api_key', /\bAIza[A-Za-z0-9_-]{35}/],
  ['google_client_secret', /\bGOCSPX-[A-Za-z0-9_-]{20,}/],
  ['llm_api_key', /\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{32}/],
  ['tavily_api_key', /\btvly-(?:dev-|prod-)?[A-Za-z0-9]{20}/],
  ['notion_token', /\b(?:ntn_|secret_)[A-Za-z0-9]{40}/],
  ['npm_token', /\bnpm_[A-Za-z0-9]{36}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,2000}\.eyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{16}/],
  ['bearer_token', /\bBearer\s{1,3}(?=[A-Za-z._~+/-]{0,200}[0-9])[A-Za-z0-9._~+/-]{24}/],
  ['url_password', /:\/\/[^\s/:@'"`${}<>]{1,100}:[^\s/@'"`${}<>*]{6,200}@/],
];
const PLACEHOLDER = /example|x{6}|placeholder|changeme|change[-_]me|your[-_]|dummy/i;
const SECRET_NAME = /(?:secret|passw(?:or)?d|token|api_?-?key|access_?-?key|private_?-?key|credential)s?$/i;

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/i;
const CONNECT_CALLS = new Set(['connect', 'createConnection', 'create_connection', 'open_connection', 'HTTPSConnection', 'HTTPConnection']);
const SCHEME_PORT = { http: 80, https: 443, ws: 80, wss: 443, ftp: 21, tcp: 443, tls: 443, nats: 4222, redis: 6379, rediss: 6379, postgres: 5432, postgresql: 5432, mysql: 3306, mongodb: 27017 };
/** Names used as identifiers in documents, not addresses to connect to. */
const NOT_ADDRESSES = /(^|\.)(example\.(com|org|net)|example|test|invalid|w3\.org|json-schema\.org|xmlsoap\.org|openxmlformats\.org)$/;

function matchKey(text) {
  for (const [kind, re] of KEY_PATTERNS) {
    const m = re.exec(text);
    if (m && !PLACEHOLDER.test(m[0])) return kind;
  }
  return null;
}

/** A value assigned to `api_key` and the like: long, mixed and random-looking. Test words pass. */
function looksRandom(v) {
  if (v.length < 16 || v.length > 500 || !/^[A-Za-z0-9_+/=.~-]+$/.test(v)) return false;
  if (!/[0-9]/.test(v) || !/[A-Za-z]/.test(v) || PLACEHOLDER.test(v) || /test|fake|sample|mock/i.test(v)) return false;
  // Words joined by dashes ("bot-lab-token-123") are names, not keys: one part must itself be mixed.
  if (!v.split(/[^A-Za-z0-9]+/).some((s) => s.length >= 12 && /[0-9]/.test(s) && /[A-Za-z]/.test(s))) return false;
  const freq = new Map();
  for (const c of v) freq.set(c, (freq.get(c) || 0) + 1);
  let bits = 0;
  for (const n of freq.values()) bits -= (n / v.length) * Math.log2(n / v.length);
  return bits >= 3.5;
}

const isP = (t, v) => Boolean(t && t.t === 'p' && t.v === v);
const isId = (t, v) => Boolean(t && t.t === 'id' && (v === undefined || t.v === v));
const isWhole = (t) => Boolean(t && t.t === 'str' && !t.open && !t.cont);

function isSecretPath(v) {
  const p = v.trim().replace(/^file:\/\//, '');
  return (
    /^(?:\/|(?:\.\.\/)+)secrets(?:\/|$)/.test(p) ||
    /(?:^|\/)run\/secrets(?:\/|$)/.test(p) ||
    /^\/proc\/(?:self|\d+)\/environ/.test(p)
  );
}

/** "host:port" of a string that is a URL to the outside, else null. */
function addressOf(tok) {
  const v = tok.v.trim();
  if (tok.cont || v.length > 2048 || /\s/.test(v)) return null;
  const m = /^([a-z][a-z0-9+]{1,15}):\/\/([^/?#\\]*)/i.exec(v);
  if (!m) return null;
  const port = SCHEME_PORT[m[1].toLowerCase().split('+')[0]];
  if (!port) return null;
  // `https://api.${region}`: the host is not known yet.
  const partial = tok.open && m[0].length === v.length;
  let authority = m[2].slice(m[2].lastIndexOf('@') + 1);
  if (partial) {
    if (!authority.endsWith(':')) return null;
    authority = authority.slice(0, -1);
  }
  return external(/:\d+$/.test(authority) ? authority : `${authority}:${port}`);
}

function external(hostPort) {
  let host;
  try {
    host = normalizeEgressHost(hostPort);
  } catch {
    return null; // in-cluster and private addresses are the NetworkPolicy's job
  }
  return NOT_ADDRESSES.test(host.split(':')[0]) ? null : host;
}

/** Rules both languages share. */
function scanTokens(toks, add) {
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t !== 'str') {
      if (t.t === 'id' && /^_0x[0-9a-f]{4,}$/i.test(t.v)) add('obfuscated', t.line, 'mangled_names', true);
      continue;
    }
    if (isSecretPath(t.v) && !t.cont) add('secret_file_access', t.line, null);
    if (t.esc >= 10) add('obfuscated', t.line, 'escaped_text', true);
    if (t.v.length >= 500 && /^[A-Za-z0-9+/_=-]+$/.test(t.v)) add('obfuscated', t.line, 'encoded_blob', true);

    const p1 = toks[i - 1];
    const p2 = toks[i - 2];
    const named = p2 && (isP(p1, ':') || isP(p1, '=')) && (p2.t === 'id' || p2.t === 'str') ? p2.v : null;
    if (named && isWhole(t) && SECRET_NAME.test(named) && looksRandom(t.v)) add('hardcoded_secret', t.line, 'assigned_value');

    const url = addressOf(t);
    if (url) add('unregistered_host', t.line, url, true);
    else if (isWhole(t) && DOMAIN.test(t.v)) {
      let callee = null;
      for (let k = i - 1; k >= 0 && k >= i - 4; k -= 1) {
        if (isP(toks[k], '(') && isId(toks[k - 1])) {
          callee = toks[k - 1].v;
          break;
        }
      }
      if ((named && /^host(name)?$/i.test(named)) || CONNECT_CALLS.has(callee)) {
        const host = external(t.v);
        // The port is written elsewhere, so only the name is known.
        if (host) add('unregistered_host', t.line, host.split(':')[0], true);
      }
    }
  }
}

function scanJs(toks, add, ctx) {
  const imports = [];
  let dynamic = false;
  const load = (name, line) => {
    if (/^\.\.?(\/|$)/.test(name)) {
      imports.push(name);
      return;
    }
    const bare = name.replace(/^node:/, '');
    const base = bare.split('/')[0];
    if (JS_MODULE_RULES[base]) add(JS_MODULE_RULES[base], line, base);
    else if (!name.startsWith('node:') && !NODE_BUILTINS.has(base)) {
      const top = bare.startsWith('@') ? bare.split('/').slice(0, 2).join('/') : base;
      if (!ctx.allowed.has(top)) add('package_not_allowed', line, top, true);
    }
  };
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const dotted = isP(prev, '.') && !isP(toks[i - 2], '.'); // `...eval` is a spread, not a member
    if (t.t === 'str') {
      // The exact name anywhere: process.getBuiltinModule('child_process'), const m = 'child_process'.
      if (isWhole(t) && /^(node:)?child_process$/.test(t.v)) add('command_exec', t.line, 'child_process');
      if (isWhole(t) && isId(prev, 'from')) load(t.v, t.line);
      if (isWhole(t) && isId(prev, 'import')) load(t.v, t.line);
      continue;
    }
    if (t.t !== 'id') continue;
    const called = isP(next, '(') || (isP(next, '?') && isP(toks[i + 2], '.') && isP(toks[i + 3], '('));
    const arg = toks[i + 2];
    if (t.v === 'require' || t.v === 'getBuiltinModule' || t.v === 'import') {
      if (isP(next, '(')) {
        if (isWhole(arg) && (isP(toks[i + 3], ')') || isP(toks[i + 3], ','))) load(arg.v, arg.line);
        else {
          dynamic = true;
          add('obfuscated', t.line, 'dynamic_import');
        }
      } else if (t.v === 'require' && !dotted && !isP(next, '.') && !isP(next, ':') && !isId(prev, 'typeof')) {
        dynamic = true;
        add('obfuscated', t.line, 'dynamic_import');
      }
    } else if (t.v === 'eval') {
      const global = dotted && isId(toks[i - 2]) && /^(globalThis|global|window|self)$/.test(toks[i - 2].v);
      if ((!dotted && !isP(next, ':')) || global) add('dynamic_code', t.line, 'eval');
    } else if (t.v === 'Function' && (!dotted || isId(toks[i - 2], 'globalThis') || isId(toks[i - 2], 'global'))) {
      if (called || isId(prev, 'new')) add('dynamic_code', t.line, 'Function');
    } else if (t.v === 'constructor' && dotted && isP(next, '(') && arg && arg.t === 'str') {
      add('dynamic_code', t.line, 'constructor');
    } else if (t.v === 'constructor' && dotted && isP(next, '.') && isId(arg, 'constructor')) {
      add('dynamic_code', t.line, 'constructor');
    } else if ((t.v === 'setTimeout' || t.v === 'setInterval') && isP(next, '(') && arg && arg.t === 'str') {
      add('dynamic_code', t.line, t.v);
    } else if (t.v === '_compile' && dotted) {
      add('dynamic_code', t.line, '_compile');
    } else if (/^(binding|_linkedBinding|dlopen)$/.test(t.v) && dotted && isId(toks[i - 2], 'process')) {
      add('command_exec', t.line, `process.${t.v}`);
    } else if (/^(process|globalThis|global)$/.test(t.v) && !dotted && isP(next, '[')) {
      if (isWhole(arg) && isP(toks[i + 3], ']')) {
        if (arg.v === 'eval' || arg.v === 'Function') add('dynamic_code', t.line, arg.v);
        if (/^(binding|_linkedBinding|dlopen)$/.test(arg.v)) add('command_exec', t.line, `process.${arg.v}`);
      } else add('obfuscated', t.line, 'dynamic_attribute');
    }
  }
  return { imports, dynamic };
}

function scanPython(toks, add, ctx) {
  const imports = [];
  let dynamic = false;
  const aliases = new Map(); // local name → module
  const load = (name, line) => {
    const top = name.split('.')[0];
    imports.push(name);
    if (PY_EXEC_MODULES.has(top)) add('command_exec', line, top);
    else if (!PYTHON_STDLIB.has(top) && !ctx.isLocal(top) && !ctx.allowed.has(top)) add('package_not_allowed', line, top, true);
  };
  const dotName = (k) => {
    let name = '';
    while (isId(toks[k]) || isP(toks[k], '.')) {
      if (isId(toks[k]) && /^(import|as)$/.test(toks[k].v)) break;
      name += toks[k].v;
      k += 1;
    }
    return [name, k];
  };
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    const prev = toks[i - 1];
    const next = toks[i + 1];
    const starts = !prev || prev.t === 'nl' || isP(prev, ';') || isP(prev, ':');
    if (t.t === 'str') {
      if (isWhole(t) && t.v === 'subprocess') add('command_exec', t.line, 'subprocess');
      continue;
    }
    if (t.t !== 'id') continue;
    if (starts && t.v === 'import') {
      let k = i + 1;
      for (;;) {
        const [name, end] = dotName(k);
        if (!name) break;
        load(name, t.line);
        k = end;
        if (isId(toks[k], 'as') && isId(toks[k + 1])) {
          aliases.set(toks[k + 1].v, name);
          k += 2;
        } else aliases.set(name.split('.')[0], name.split('.')[0]);
        if (!isP(toks[k], ',')) break;
        k += 1;
      }
      continue;
    }
    if (starts && t.v === 'from') {
      const [name, end] = dotName(i + 1);
      if (!name || !isId(toks[end], 'import')) continue;
      const relative = name.startsWith('.');
      if (relative) imports.push(name);
      else load(name, t.line);
      let k = end + 1;
      if (isP(toks[k], '(')) k += 1;
      while (isId(toks[k])) {
        const item = toks[k].v;
        imports.push(name.endsWith('.') ? name + item : `${name}.${item}`);
        if (/^(os|posix|nt)$/.test(name) && PY_OS_EXEC.test(item)) add('command_exec', toks[k].line, `os.${item}`);
        if (name === 'asyncio' && item === 'subprocess') add('command_exec', toks[k].line, 'asyncio.subprocess');
        if (/^(pickle|marshal)$/.test(name) && /^loads?$/.test(item)) add('dynamic_code', toks[k].line, name);
        const as = isId(toks[k + 1], 'as') && isId(toks[k + 2]);
        if (!relative) aliases.set(as ? toks[k + 2].v : item, `${name}.${item}`);
        k += as ? 3 : 1;
        if (!isP(toks[k], ',')) break;
        k += 1;
      }
      continue;
    }
    const dotted = isP(prev, '.');
    const owner = dotted && isId(toks[i - 2]) ? aliases.get(toks[i - 2].v) || toks[i - 2].v : null;
    const target = dotted ? null : aliases.get(t.v);
    if (dotted && /^(os|posix|nt)$/.test(owner) && PY_OS_EXEC.test(t.v)) {
      add('command_exec', t.line, `os.${t.v}`);
    } else if (/^(create_subprocess_(exec|shell)|subprocess_(exec|shell))$/.test(t.v)) {
      add('command_exec', t.line, `asyncio.${t.v}`);
    } else if (dotted && /^(pickle|marshal)$/.test(owner) && /^loads?$/.test(t.v)) {
      add('dynamic_code', t.line, owner);
    } else if (t.v === '__import__' || (dotted && owner === 'importlib' && t.v === 'import_module') || target === 'importlib.import_module') {
      const arg = toks[i + 2];
      if (isP(next, '(') && isWhole(arg) && (isP(toks[i + 3], ')') || isP(toks[i + 3], ','))) load(arg.v, t.line);
      else {
        dynamic = true;
        add('obfuscated', t.line, 'dynamic_import');
      }
    } else if (/^(eval|exec)$/.test(t.v)) {
      const own = dotted ? owner === 'builtins' || owner === '__builtins__' : !isId(prev, 'def') && !isP(next, '=');
      if (own) add('dynamic_code', t.line, t.v);
    } else if (t.v === 'compile' && isP(next, '(') && ((!dotted && !isId(prev, 'def')) || owner === 'builtins')) {
      add('dynamic_code', t.line, 'compile');
    } else if (t.v === '__builtins__' && !isP(next, '.')) {
      add('dynamic_code', t.line, '__builtins__');
    } else if (t.v === 'getattr' && !dotted && isP(next, '(') && isId(toks[i + 2]) && isP(toks[i + 3], ',')) {
      const mod = aliases.get(toks[i + 2].v) || toks[i + 2].v;
      const attr = toks[i + 4];
      if (!/^(os|posix|nt|builtins|__builtins__|sys|importlib)$/.test(mod)) continue;
      if (!isWhole(attr)) add('obfuscated', t.line, 'dynamic_attribute');
      else if (/^(os|posix|nt)$/.test(mod) && PY_OS_EXEC.test(attr.v)) add('command_exec', t.line, `os.${attr.v}`);
      else if (/^(eval|exec|compile)$/.test(attr.v)) add('dynamic_code', t.line, attr.v);
    }
  }
  return { imports, dynamic };
}

/** Files that importing `from` can load, by the loader's own rules. */
function resolveImports(from, found, python, files) {
  const dir = path.posix.dirname(from);
  if (!python) {
    return found.map((id) => {
      const p = path.posix.normalize(path.posix.join(dir, id));
      return p.endsWith('.js') ? p : `${p}.js`;
    });
  }
  const out = [];
  for (const name of found) {
    const dots = /^\.*/.exec(name)[0].length;
    let base = '';
    if (dots) {
      base = dir;
      for (let k = 1; k < dots; k += 1) base = path.posix.dirname(base);
      if (base === '.') base = '';
    }
    let p = base;
    if (dots) out.push(path.posix.join(p, '__init__.py'));
    for (const part of name.slice(dots).split('.').filter(Boolean)) {
      p = p ? `${p}/${part}` : part;
      out.push(`${p}.py`, `${p}/__init__.py`);
    }
  }
  return out.filter((p) => files.has(p));
}

function safeText(v, max) {
  // eslint-disable-next-line no-control-regex
  const s = String(v).replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, max);
  return matchKey(s) ? '(hidden)' : s;
}

/**
 * @param {Buffer} buf bundle bytes
 * @param {{ kind: 'agent'|'mcp', runtime: 'nodejs'|'python', entrypoint: string, limits?: object }} opts
 * @returns {{ status: 'done'|'incomplete'|'failed', error: string|null, files: number,
 *             findings: {rule:string,file:string,line:number,detail:string|null}[],
 *             skipped: {file:string,reason:string}[] }}
 *   unregistered_host findings list every outside address; the reader drops the registered ones,
 *   so editing the registration needs no new scan (bundle-scans.js).
 */
function scanBundle(buf, opts) {
  const limits = { ...LIMITS, ...(opts.limits || {}) };
  const failed = (error) => ({ status: 'failed', error, files: 0, findings: [], skipped: [] });
  if (buf.length > limits.bundleBytes) return failed('bundle_too_large');
  const python = opts.runtime === 'python';
  const ext = python ? '.py' : '.js';
  let files;
  let entry;
  try {
    const { mod } = splitEntrypoint(opts.entrypoint);
    if (isZip(buf)) {
      files = unzipToMap(buf, { maxFiles: limits.files, maxBytes: limits.totalBytes });
      entry = resolveEntryFile(files, mod, ext);
    } else {
      entry = `main${ext}`;
      files = new Map([[entry, buf]]);
    }
  } catch (err) {
    return failed(/^(bundle|entrypoint)_/.test(err.message) ? err.message : 'bundle_zip_corrupt');
  }

  const ctx = {
    allowed: new Set(ALLOWED_PACKAGES[`${opts.kind}-${opts.runtime}`] || []),
    isLocal: (top) => files.has(`${top}.py`) || [...files.keys()].some((f) => f.startsWith(`${top}/`)),
  };
  const perFile = new Map();
  const skipped = [];
  for (const [file, data] of files) {
    const found = new Map();
    const add = (rule, line, detail, onlyLoaded = false) => {
      const key = `${rule}|${line}|${detail}`;
      if (found.size < 2000 && !found.has(key)) found.set(key, { rule, line, detail, onlyLoaded });
    };
    const info = { found, imports: [], dynamic: false };
    perFile.set(file, info);
    const suffix = path.posix.extname(file).toLowerCase();
    if (BINARY_EXT.has(suffix)) {
      add('obfuscated', 1, 'binary_file');
      continue;
    }
    const isJs = JS_EXT.has(suffix);
    const isPy = PY_EXT.has(suffix);
    if (data.length > limits.fileBytes) {
      skipped.push({ file, reason: 'file_too_large' });
      continue;
    }
    if (data.includes(0)) {
      if (isJs || isPy) skipped.push({ file, reason: 'not_text' });
      continue;
    }
    const text = data.toString('utf8').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    lines.forEach((l, n) => {
      const kind = matchKey(l);
      if (kind) add('hardcoded_secret', n + 1, kind);
      if ((isJs || isPy) && l.length > 5000) add('obfuscated', n + 1, 'very_long_line', true);
    });
    try {
      if (isJs || isPy) {
        const toks = isPy ? lexPython(text) : lexJs(text);
        scanTokens(toks, add);
        const got = isPy ? scanPython(toks, add, ctx) : scanJs(toks, add, ctx);
        info.imports = resolveImports(file, got.imports, isPy, files);
        info.dynamic = got.dynamic;
      } else if (suffix === '.json') {
        scanTokens(lexJs(text), (rule, ...rest) => rule === 'hardcoded_secret' && add(rule, ...rest));
      }
    } catch (err) {
      if (!err.scan && !(err instanceof RangeError)) throw err;
      if (isJs || isPy) skipped.push({ file, reason: err.scan || 'parse_failed' });
    }
  }

  // Tests and tools that the entry never loads may name any package or address. One import the scan
  // cannot follow (or a file it could not read) means anything may be loaded, so every file counts.
  const loaded = new Set();
  const queue = [entry];
  let all = false;
  const unread = new Set(skipped.map((s) => s.file));
  while (queue.length) {
    const f = queue.pop();
    if (loaded.has(f) || !perFile.has(f)) continue;
    loaded.add(f);
    if (perFile.get(f).dynamic || unread.has(f)) all = true;
    queue.push(...perFile.get(f).imports);
  }

  const findings = [];
  const counts = {};
  let truncated = false;
  for (const file of [...perFile.keys()].sort()) {
    const list = [...perFile.get(file).found.values()].sort((a, b) => a.line - b.line);
    for (const { rule, line, detail, onlyLoaded } of list) {
      if (onlyLoaded && !all && !loaded.has(file)) continue;
      counts[rule] = (counts[rule] || 0) + 1;
      if (counts[rule] > limits.findingsPerRule) {
        truncated = true;
        continue;
      }
      findings.push({ rule, file: safeText(file, 200), line, detail: detail == null ? null : safeText(detail, 120) });
    }
  }
  const error = skipped.length ? 'files_not_scanned' : truncated ? 'too_many_findings' : null;
  return {
    status: error ? 'incomplete' : 'done',
    error,
    files: files.size,
    findings,
    skipped: skipped.slice(0, 50).map((s) => ({ file: safeText(s.file, 200), reason: s.reason })),
  };
}

module.exports = { scanBundle, LIMITS };
