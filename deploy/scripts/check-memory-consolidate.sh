#!/usr/bin/env bash
# Gate: consolidate type-promotion CronJob is RETIRED (absorbed into capture topic LTM).
# Library promote.rs may remain for historical tests; product path must not apply CronJob.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/memory-consolidate-promotion.md"
LTM="$ROOT/deploy/docs/memory-capture-topic-ltm.md"
ARCH="$ROOT/ARCHITECTURE.md"
DESIGN="$ROOT/services/memory/DESIGN.md"
APPLY="$ROOT/deploy/scripts/apply-product.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$LTM" ]] || fail "missing topic LTM doc"
grep -Eqi 'DEPRECATED|퇴역' "$DOC" || fail "consolidate-promotion.md must be marked DEPRECATED"
grep -Eqi '퇴역|deprecated|persist_capture_result' "$LTM" || fail "LTM doc must retire consolidate promote"
grep -Eqi '퇴역|deprecated' "$ARCH" || fail "ARCHITECTURE must mark consolidate 퇴역"
grep -Eqi 'DEPRECATED|퇴역' "$DESIGN" || fail "DESIGN must mark consolidate deprecated"

# Product apply must not install consolidate CronJob
if grep -Eq '^\s*memory-consolidate\s*$' "$APPLY"; then
  fail "apply-product must not list memory-consolidate"
fi

# Hardcode batch list should not require consolidate cron as active product
ok "consolidate type-promotion retired (capture topic LTM)"
echo "check-memory-consolidate: PASS"
