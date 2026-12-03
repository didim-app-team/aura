#!/usr/bin/env bash
# Gateway inflight release contract — Rust parity.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/gateway-inflight-release.md"
LIB="$ROOT/services/gateway/src/lib.rs"
RL="$ROOT/services/gateway/src/rate_limit.rs"
MAIN="$ROOT/services/gateway/src/main.rs"
ROADMAP="$ROOT/ROADMAP.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$LIB" ]] || fail "missing gateway lib.rs"
[[ -f "$RL" ]] || fail "missing rate_limit.rs"
[[ -f "$MAIN" ]] || fail "missing gateway main.rs"
[[ ! -d "$ROOT/services/gateway/js" ]] || fail "gateway/js must be removed"

grep -Eqi 'release|inflight' "$DOC" || fail "doc must cover inflight release"
grep -Eqi 'release|inflight' "$LIB" "$RL" || fail "gateway rust must implement release/inflight"
grep -q 'InflightReleaseOnce' "$MAIN" || fail "main.rs must wire InflightReleaseOnce"
grep -q 'SseCancelRelease' "$MAIN" || fail "main.rs must wire SseCancelRelease (cancel)"
grep -q 'release_inflight_from_event\|spawn_done_error_release' "$MAIN" \
  || fail "main.rs must subscribe done/error for release"

(cd "$ROOT" && cargo test -p aura-gateway --offline) || fail "aura-gateway tests failed"

grep -Eq '\[x\].*inflight' "$ROADMAP" \
  || fail "ROADMAP must cover inflight release"

ok "gateway inflight release (Rust)"
echo "check-gateway-inflight-release: PASS"
