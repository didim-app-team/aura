#!/usr/bin/env bash
# M5 static gate: LLM Gateway response exact-match cache (ARCHITECTURE §9.4).
# Exit 0 on PASS. Non-goals: semantic cache · Redis-as-queue · live provider keys.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/llm-gateway-cache.md"
BASE_DOC="$ROOT/deploy/docs/llm-gateway.md"
DESIGN="$ROOT/services/llm-gateway/DESIGN.md"
RS_LIB="$ROOT/services/llm-gateway/src/lib.rs"
RS_CACHE="$ROOT/services/llm-gateway/src/cache.rs"
RS_MAIN="$ROOT/services/llm-gateway/src/main.rs"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$BASE_DOC" ]] || fail "missing $BASE_DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$RS_LIB" ]] || fail "missing Rust lib.rs"
[[ -f "$RS_CACHE" ]] || fail "missing Rust cache.rs"
[[ -f "$RS_MAIN" ]] || fail "missing Rust main.rs"

grep -Eq 'ResponseCache|exact_match_cache_key|aura\.cache|cache_marker' "$RS_LIB" "$RS_CACHE" \
  || fail "Rust must implement ResponseCache / exact_match key / aura.cache marker"
grep -Eq 'nopsy-cache|nopsy_cache|CacheProfile::Aura' "$RS_CACHE" "$ROOT/services/llm-gateway/src/nopsy_pipe.rs" \
  || fail "cache key must consume nopsy-cache profile aura"
grep -q 'CacheProfile::Aura' "$ROOT/services/llm-gateway/src/nopsy_pipe.rs" \
  || fail "cache profile must be aura"
grep -q 'aura_profile_caches_omitted_temperature_tool_calls_and_fallback' \
  "$ROOT/services/llm-gateway/src/parity_tests.rs" \
  || fail "aura cache profile must keep omitted temperature, tool_calls, and Fallback store"
grep -Eq 'DEFAULT_CACHE_TTL_SECS|300' "$RS_CACHE" \
  || fail "cache TTL default must be 300s"
grep -Eqi 'exact_match|exact-match' "$RS_CACHE" "$DOC" \
  || fail "must name exact_match kind"
grep -Eqi 'semantic' "$DOC" || fail "doc must state semantic cache non-goal"
grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -q 'llm-gateway-cache.md' "$DESIGN" || fail "DESIGN must link llm-gateway-cache.md"
grep -Eq 'ResponseCache|exact-match|aura\.cache' "$DESIGN" \
  || fail "DESIGN must mention ResponseCache / exact-match / aura.cache"
grep -Eq 'ResponseCache|Some\(&st\.cache\)' "$RS_MAIN" \
  || fail "main must wire ResponseCache into chat_completions"

grep -Eq 'llm-gateway-cache\.md|exact-match cache|response exact-match' "$ARCH" \
  || fail "ARCHITECTURE must link llm-gateway-cache"
grep -Eq '\[x\].*exact-match cache|\[x\].*response exact-match cache|\[x\].*llm-gateway-cache' "$ROADMAP" \
  || fail "ROADMAP exact-match cache checkbox must be [x]"
grep -q 'check-llm-gateway-cache' "$SETUP" \
  || fail "SETUP must name check-llm-gateway-cache.sh"
grep -Eq 'llm-gateway-cache|exact-match cache|ResponseCache' "$AGENTS" \
  || fail "AGENTS must mention llm-gateway-cache / exact-match cache"

(cd "$ROOT" && cargo test -p aura-llm-gateway --quiet) || fail "cargo test -p aura-llm-gateway failed"

ok "llm-gateway exact-match ResponseCache + aura.cache marker + TTL 300s"
echo "check-llm-gateway-cache: PASS"
