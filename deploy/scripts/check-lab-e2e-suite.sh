#!/usr/bin/env bash
# Static gate: lab E2E suite docs + scripts + AGENTS/ROADMAP links.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/lab-e2e-suite.md"
INJECT_DOC="$ROOT/deploy/docs/memory-inject-e2e.md"
AGENTS="$ROOT/AGENTS.md"
ROADMAP="$ROOT/ROADMAP.md"
SMOKE="$ROOT/deploy/scripts/smoke-lab-e2e.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$INJECT_DOC" ]] || fail "missing $INJECT_DOC"
[[ -f "$SMOKE" ]] || fail "missing $SMOKE"

grep -q 'smoke-lab-e2e' "$DOC" || fail "suite doc must name smoke-lab-e2e"
grep -q 'smoke-admin-register-invoke' "$DOC" || fail "suite doc must name D smoke"
grep -q 'smoke-memory-inject-e2e' "$DOC" || fail "suite doc must name B smoke"
grep -q 'smoke-gateway-agent-invoke' "$DOC" || fail "suite doc must name invoke smoke"
grep -q 'smoke-gateway-after-seq' "$DOC" || fail "suite doc must name C smoke"
grep -Eqi 'port-forward 금지|port-forward.*금지' "$DOC" || fail "suite must forbid port-forward"
grep -Eqi 'Playwright|Non-goals' "$DOC" || fail "suite must state Non-goals"

for s in \
  smoke-admin-register-invoke.sh \
  smoke-admin-register-invoke-inner.sh \
  smoke-memory-inject-e2e.sh \
  smoke-memory-inject-e2e-inner.sh \
  smoke-gateway-after-seq.sh \
  smoke-gateway-after-seq-inner.sh \
  smoke-lab-e2e.sh
do
  [[ -f "$ROOT/deploy/scripts/$s" ]] || fail "missing deploy/scripts/$s"
done

grep -q 'lab-e2e-suite.md' "$AGENTS" || fail "AGENTS.md must link lab-e2e-suite"
grep -q 'smoke-lab-e2e' "$AGENTS" || fail "AGENTS.md must name smoke-lab-e2e"
grep -q 'Lab E2E Suite' "$ROADMAP" || fail "ROADMAP must log Lab E2E Suite"

SMOKE_LAB_E2E_STATIC=1 bash "$SMOKE" || fail "static smoke-lab-e2e failed"

ok "lab E2E suite docs + scripts"
echo "check-lab-e2e-suite: PASS"
