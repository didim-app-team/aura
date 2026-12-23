'use strict';

/**
 * Tokenizers for the bundle scan (deploy/docs/bundle-static-scan.md). They read text and never run it.
 * Token: { t: 'id'|'str'|'num'|'re'|'p'|'nl', v, line, open?, cont?, esc? }
 *   str.v = decoded value · open = an expression follows it (`a${`) · cont = an expression precedes it
 *   esc = number of \x / \u00 escapes that hide a plain character
 */

const MAX_TOKENS = 400_000;

function lexError(code, line) {
  const err = new Error(code);
  err.scan = code;
  err.line = line;
  return err;
}

const ID_START = /[A-Za-z_$\u0080-\uffff]/;
const ID_PART = /[\w$\u0080-\uffff]/;
const DIGIT = /[0-9]/;
const SIMPLE = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07' };

/** Reads one escape at src[i] === '\\'. Returns [text, nextIndex, hidesPlainChar]. */
function readEscape(src, i) {
  const c = src[i + 1];
  if (c === undefined) return ['', i + 1, 0];
  if (c === '\r' && src[i + 2] === '\n') return ['', i + 3, 0];
  if (c === '\n') return ['', i + 2, 0];
  let m = null;
  if (c === 'x') m = /^[0-9a-fA-F]{2}/.exec(src.slice(i + 2, i + 4));
  else if (c === 'u' && src[i + 2] === '{') m = /^\{([0-9a-fA-F]{1,6})\}/.exec(src.slice(i + 2, i + 10));
  else if (c === 'u') m = /^[0-9a-fA-F]{4}/.exec(src.slice(i + 2, i + 6));
  else if (c === 'U') m = /^[0-9a-fA-F]{8}/.exec(src.slice(i + 2, i + 10));
  else if (c >= '0' && c <= '7') {
    m = /^[0-7]{1,3}/.exec(src.slice(i + 1, i + 4));
    const code = parseInt(m[0], 8);
    return [String.fromCharCode(code), i + 1 + m[0].length, code > 31 && code < 127 ? 1 : 0];
  }
  if (m) {
    const code = parseInt(m[1] || m[0], 16);
    const text = code <= 0x10ffff ? String.fromCodePoint(code) : '';
    return [text, i + 2 + m[0].length, code > 31 && code < 127 ? 1 : 0];
  }
  return [SIMPLE[c] || c, i + 2, 0];
}

const REGEX_AFTER = new Set([
  'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'instanceof', 'do', 'else', 'yield', 'await',
]);
const CONTROL = new Set(['if', 'while', 'for', 'with']);

function lexJs(src) {
  const out = [];
  let line = 1;
  let i = 0;
  const braces = []; // 'b' block or object · 't' template expression
  const parens = []; // true when the '(' belongs to if/while/for/with
  let controlClosed = false;
  const push = (tok) => {
    if (out.length >= MAX_TOKENS) throw lexError('too_many_tokens', line);
    out.push(tok);
  };

  const template = (cont) => {
    const at = line;
    let v = '';
    let esc = 0;
    while (i < src.length) {
      const c = src[i];
      if (c === '`') {
        i += 1;
        push({ t: 'str', v, line: at, esc, cont, open: false });
        return;
      }
      if (c === '$' && src[i + 1] === '{') {
        i += 2;
        push({ t: 'str', v, line: at, esc, cont, open: true });
        push({ t: 'p', v: '${', line });
        braces.push('t');
        return;
      }
      if (c === '\\') {
        if (src[i + 1] === '\n' || src[i + 1] === '\r') line += 1;
        const [text, next, hid] = readEscape(src, i);
        v += text;
        i = next;
        esc += hid;
        continue;
      }
      if (c === '\n') line += 1;
      v += c;
      i += 1;
    }
    throw lexError('parse_failed', at);
  };

  const regexAllowed = () => {
    const p = out[out.length - 1];
    if (!p) return true;
    if (p.t === 'id') return REGEX_AFTER.has(p.v);
    if (p.t !== 'p') return false;
    if (p.v === ')') return controlClosed;
    return p.v !== ']';
  };

  if (src.startsWith('#!')) while (i < src.length && src[i] !== '\n') i += 1;
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\ufeff' || c === '\u00a0') {
      i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end < 0) throw lexError('parse_failed', line);
      for (let k = i; k < end; k += 1) if (src[k] === '\n') line += 1;
      i = end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const at = line;
      let v = '';
      let esc = 0;
      i += 1;
      for (;;) {
        const s = src[i];
        if (s === undefined || s === '\n') throw lexError('parse_failed', at);
        if (s === c) {
          i += 1;
          break;
        }
        if (s === '\\') {
          if (src[i + 1] === '\n' || src[i + 1] === '\r') line += 1;
          const [text, next, hid] = readEscape(src, i);
          v += text;
          i = next;
          esc += hid;
          continue;
        }
        v += s;
        i += 1;
      }
      push({ t: 'str', v, line: at, esc, open: false, cont: false });
      continue;
    }
    if (c === '`') {
      i += 1;
      template(false);
      continue;
    }
    if (c === '/' && regexAllowed()) {
      let k = i + 1;
      let cls = false;
      while (k < src.length && src[k] !== '\n' && (cls || src[k] !== '/')) {
        if (src[k] === '\\') k += 1;
        else if (src[k] === '[') cls = true;
        else if (src[k] === ']') cls = false;
        k += 1;
      }
      if (src[k] === '/') {
        k += 1;
        while (k < src.length && ID_PART.test(src[k])) k += 1;
        push({ t: 're', v: '', line });
        i = k;
        continue;
      }
    }
    if (DIGIT.test(c)) {
      let k = i + 1;
      while (k < src.length && /[\w.]/.test(src[k])) k += 1;
      push({ t: 'num', v: src.slice(i, Math.min(k, i + 40)), line });
      i = k;
      continue;
    }
    if (ID_START.test(c) || (c === '\\' && src[i + 1] === 'u')) {
      let v = '';
      while (i < src.length) {
        if (src[i] === '\\' && src[i + 1] === 'u') {
          const [text, next] = readEscape(src, i);
          v += text;
          i = next;
        } else if (ID_PART.test(src[i])) {
          v += src[i];
          i += 1;
        } else break;
      }
      push({ t: 'id', v, line });
      continue;
    }
    i += 1;
    if (c === '(') {
      const p = out[out.length - 1];
      parens.push(Boolean(p && p.t === 'id' && CONTROL.has(p.v)));
    } else if (c === ')') {
      controlClosed = parens.pop() === true;
    } else if (c === '{') {
      braces.push('b');
    } else if (c === '}') {
      if (braces.pop() === 't') {
        push({ t: 'p', v: '$}', line });
        template(true);
        continue;
      }
    }
    push({ t: 'p', v: c, line });
  }
  if (braces.includes('t')) throw lexError('parse_failed', line);
  return foldStrings(out, false);
}

const PY_PREFIX = /^(?:[rbuft]|br|rb|fr|rf|tr|rt)$/i;

function lexPython(src, startLine = 1, depth = 0, budget = { n: 0 }) {
  const out = [];
  let line = startLine;
  let i = 0;
  let nest = 0;
  const push = (tok) => {
    budget.n += 1;
    if (budget.n > MAX_TOKENS) throw lexError('too_many_tokens', line);
    out.push(tok);
  };

  const string = (prefix) => {
    const at = line;
    const raw = /r/i.test(prefix);
    const fmt = /[ft]/i.test(prefix);
    const q = src[i];
    const long = src.startsWith(q.repeat(3), i);
    const close = long ? q.repeat(3) : q;
    i += close.length;
    let v = '';
    let esc = 0;
    let cont = false;
    for (;;) {
      if (i >= src.length || (!long && src[i] === '\n')) throw lexError('parse_failed', at);
      if (src.startsWith(close, i)) {
        i += close.length;
        push({ t: 'str', v, line: at, esc, cont, open: false });
        return;
      }
      const s = src[i];
      if (s === '\\') {
        if (src[i + 1] === '\n') line += 1;
        if (raw) {
          v += src.slice(i, i + 2);
          i += 2;
        } else {
          const [text, next, hid] = readEscape(src, i);
          v += text;
          i = next;
          esc += hid;
        }
        continue;
      }
      if (fmt && (s === '{' || s === '}') && src[i + 1] === s) {
        v += s;
        i += 2;
        continue;
      }
      if (fmt && s === '{') {
        push({ t: 'str', v, line: at, esc, cont, open: true });
        v = '';
        esc = 0;
        cont = true;
        const from = i + 1;
        const exprLine = line;
        let deep = 1;
        i += 1;
        while (deep > 0) {
          if (i >= src.length || src.startsWith(close, i)) throw lexError('parse_failed', at);
          if (src[i] === '{') deep += 1;
          else if (src[i] === '}') deep -= 1;
          else if (src[i] === '\n') line += 1;
          i += 1;
        }
        if (depth > 5) throw lexError('parse_failed', at);
        push({ t: 'p', v: '${', line: exprLine });
        for (const tok of lexPython(src.slice(from, i - 1), exprLine, depth + 1, budget)) out.push(tok);
        push({ t: 'p', v: '$}', line });
        continue;
      }
      if (s === '\n') line += 1;
      v += s;
      i += 1;
    }
  };

  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      if (nest === 0) push({ t: 'nl', v: '', line });
      line += 1;
      i += 1;
      continue;
    }
    if (c === '\\' && /[\r\n]/.test(src[i + 1] || '')) {
      i += src[i + 1] === '\r' && src[i + 2] === '\n' ? 3 : 2;
      line += 1;
      continue;
    }
    if (/[ \t\r\f\ufeff]/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      string('');
      continue;
    }
    if (DIGIT.test(c)) {
      let k = i + 1;
      while (k < src.length && /[\w.]/.test(src[k])) k += 1;
      push({ t: 'num', v: src.slice(i, Math.min(k, i + 40)), line });
      i = k;
      continue;
    }
    if (ID_START.test(c)) {
      let k = i + 1;
      while (k < src.length && ID_PART.test(src[k])) k += 1;
      const word = src.slice(i, k);
      i = k;
      if ((src[i] === "'" || src[i] === '"') && PY_PREFIX.test(word)) string(word);
      // Python reads identifiers in NFKC form: a full-width "eval" is eval.
      else push({ t: 'id', v: word.normalize('NFKC'), line });
      continue;
    }
    if (c === '(' || c === '[' || c === '{') nest += 1;
    if ((c === ')' || c === ']' || c === '}') && nest > 0) nest -= 1;
    push({ t: 'p', v: c, line });
    i += 1;
  }
  return depth ? out : foldStrings(out, true);
}

/** 'child_' + 'process' → one string (Python also joins neighbours). Pieces are collected, then joined once. */
function foldStrings(tokens, adjacent) {
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const first = tokens[i];
    if (first.t !== 'str' || first.open) {
      out.push(first);
      continue;
    }
    const parts = [first.v];
    let last = first;
    let esc = first.esc;
    while (!last.open) {
      const a = tokens[i + 1];
      const b = tokens[i + 2];
      let next = null;
      if (a && a.t === 'p' && a.v === '+' && b && b.t === 'str' && !b.cont) {
        next = b;
        i += 2;
      } else if (adjacent && a && a.t === 'str' && !a.cont) {
        next = a;
        i += 1;
      }
      if (!next) break;
      parts.push(next.v);
      esc += next.esc;
      last = next;
    }
    out.push(parts.length === 1 ? first : { t: 'str', v: parts.join(''), line: first.line, esc, cont: first.cont, open: last.open });
  }
  return out;
}

module.exports = { lexJs, lexPython, MAX_TOKENS };
