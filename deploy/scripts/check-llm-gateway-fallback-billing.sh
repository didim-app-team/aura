#!/usr/bin/env bash
# M5 static gate: LLM Gateway Fallback 모델 + 테넌트 과금 대시보드 (ARCHITECTURE §9.4).
# Exit 0 on PASS. Non-goals: live provider keys · PG invoice · SPA.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/llm-gateway-fallback-billing.md"
BASE_DOC="$ROOT/deploy/docs/llm-gateway.md"
DESIGN="$ROOT/services/llm-gateway/DESIGN.md"
RS_LIB="$ROOT/services/llm-gateway/src/lib.rs"
DEP="$ROOT/deploy/k8s/llm-gateway/deployment.yaml"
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
[[ -f "$DEP" ]] || fail "missing $DEP"

grep -Eq 'fallback_used|attempts|ChatProvider' "$RS_LIB" \
  || fail "Rust must implement providers/fallback_used/attempts"
grep -Eq 'all_providers_failed|attempts' "$RS_LIB" \
  || fail "Rust must expose all_providers_failed + attempts"
grep -Eq 'PROVIDER_REJECTED|hop_status' "$RS_LIB" \
  || fail "4xx provider_rejected must return without fallback"
grep -Eq '408 \| 429' "$ROOT/services/llm-gateway/src/providers.rs" \
  || fail "408 and 429 must stay fallback-eligible"
grep -q 'aura_only_4xx_does_not_fall_back' "$ROOT/services/llm-gateway/src/parity_tests.rs" \
  || fail "aura only 4xx must not fall back to the next provider"
grep -q 'aura_only_408_429_falls_back' "$ROOT/services/llm-gateway/src/parity_tests.rs" \
  || fail "408 and 429 must fall back to the next provider"
grep -Eq 'BillingStore|usage\(|cost_usd' "$RS_LIB" \
  || fail "Rust must implement billing usage aggregate"
grep -q '/v1/billing/usage' "$DOC" || fail "doc must name /v1/billing/usage"

grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eqi 'Fallback|fallback' "$DOC" || fail "doc must describe Fallback"
grep -q 'llm-gateway-fallback-billing.md' "$DESIGN" \
  || fail "DESIGN must link llm-gateway-fallback-billing.md"
grep -Eq 'billing/usage|Fallback' "$DESIGN" \
  || fail "DESIGN must mention Fallback/billing"

grep -q '/v1/billing/usage' "$DEP" \
  || fail "Deployment stub must mention /v1/billing/usage"

grep -Eq 'llm-gateway-fallback-billing\.md|Fallback.*과금|과금 대시보드' "$ARCH" \
  || fail "ARCHITECTURE must link fallback/billing"
grep -Eq '\[x\].*Fallback.*과금|\[x\].*llm-gateway-fallback-billing|\[x\].*Fallback 모델' "$ROADMAP" \
  || fail "ROADMAP Fallback/과금 checkbox must be [x]"
grep -q 'check-llm-gateway-fallback-billing' "$SETUP" \
  || fail "SETUP must name check-llm-gateway-fallback-billing.sh"
grep -Eq 'llm-gateway-fallback-billing|Fallback.*과금' "$AGENTS" \
  || fail "AGENTS must mention fallback/billing"

(cd "$ROOT" && cargo test -p aura-llm-gateway --quiet) || fail "cargo test -p aura-llm-gateway failed"

ok "llm-gateway Fallback chain + tenant billing usage dashboard"
echo "check-llm-gateway-fallback-billing: PASS"
