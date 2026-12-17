'use strict';

/**
 * 관리자 입력 항목 `allowed_stores`(여러 줄) → [{ name, label }].
 * 한 줄 = `store_nm` 또는 `store_nm: 설명`. 빈 줄 · `#` 주석 줄은 건너뛴다.
 * 이름은 엔진 검사(_TABLE_NAME_RE)와 같은 규칙만 받는다 — 어긋난 줄은 버린다(매 호출 실패 대신).
 */

const STORE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseStores(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf(':');
    const name = (i < 0 ? line : line.slice(0, i)).trim();
    const label = i < 0 ? '' : line.slice(i + 1).trim();
    if (!STORE_NAME.test(name) || seen.has(name)) continue;
    seen.add(name);
    out.push({ name, label });
  }
  return out;
}

module.exports = { parseStores, STORE_NAME };
