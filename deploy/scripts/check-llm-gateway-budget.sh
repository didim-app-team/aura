#!/usr/bin/env bash
# M5 static gate: LLM Gateway tenant hard $ budget (ARCHITECTURE §9.4).
# Exit 0 on PASS. Non-goals: Admin UI · PG invoice ledger · live provider keys.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/llm-gateway-budget.md"
BASE_DOC="$ROOT/deploy/docs/llm-gateway.md"
BILLING_DOC="$ROOT/deploy/docs/llm-gateway-fallback-billing.md"
DESIGN="$ROOT/services/llm-gateway/DESIGN.md"
RS_LIB="$ROOT/services/llm-gateway/src/lib.rs"
RS_BUDGET="$ROOT/services/llm-gateway/src/budget.rs"
RS_MAIN="$ROOT/services/llm-gateway/src/main.rs"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$BASE_DOC" ]] || fail "missing $BASE_DOC"
[[ -f "$BILLING_DOC" ]] || fail "missing $BILLING_DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$RS_LIB" ]] || fail "missing Rust lib.rs"
[[ -f "$RS_BUDGET" ]] || fail "missing Rust budget.rs"
[[ -f "$RS_MAIN" ]] || fail "missing Rust main.rs"

grep -Eq 'TenantBudgetBook|budget_exceeded|max_budget|budget_duration' "$RS_LIB" "$RS_BUDGET" \
  || fail "Rust must implement TenantBudgetBook / max_budget / budget_exceeded"
grep -Eq '402|budget_exceeded' "$RS_LIB" "$DOC" \
  || fail "over-budget must be HTTP 402 budget_exceeded"
grep -Eq 'cost_usd_since|recorded_at_ms' "$RS_LIB" \
  || fail "BillingStore must expose cost_usd_since / recorded_at_ms (same SoR)"
grep -Eq 'budget_book_from_providers_json|Some\(&st\.budget\)' "$RS_MAIN" \
  || fail "main must wire TenantBudgetBook into chat_completions"
grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eqi 'Admin|플랜' "$DOC" || fail "doc must state Admin/plan UI non-goal"
grep -q 'llm-gateway-budget.md' "$DESIGN" || fail "DESIGN must link llm-gateway-budget.md"
grep -Eq 'TenantBudgetBook|max_budget|budget_exceeded|hard \$ budget' "$DESIGN" \
  || fail "DESIGN must mention hard budget / TenantBudgetBook"

grep -Eq 'llm-gateway-budget\.md|hard \$ budget|max_budget' "$ARCH" \
  || fail "ARCHITECTURE must link llm-gateway-budget / hard \$ budget"
grep -Eq '\[x\].*하드 \$ budget|\[x\].*hard \$ budget|\[x\].*max_budget|\[x\].*llm-gateway-budget' "$ROADMAP" \
  || fail "ROADMAP hard \$ budget checkbox must be [x]"
grep -q 'check-llm-gateway-budget' "$SETUP" \
  || fail "SETUP must name check-llm-gateway-budget.sh"
grep -Eq 'llm-gateway-budget|hard \$ budget|TenantBudgetBook|max_budget' "$AGENTS" \
  || fail "AGENTS must mention llm-gateway-budget / hard \$ budget"

# Root-owned ./target (lab images) → use an agent-writable dir when unset.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/aura-llm-gateway-target}"
(cd "$ROOT" && cargo test -p aura-llm-gateway --quiet) || fail "cargo test -p aura-llm-gateway failed"

ok "llm-gateway hard \$ budget (max_budget+budget_duration → 402) + BillingStore SoR"
echo "check-llm-gateway-budget: PASS"
