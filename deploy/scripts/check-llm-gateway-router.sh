#!/usr/bin/env bash
# M5.1 static gate: LLM Gateway aura-auto heuristic content router (ARCHITECTURE §9.4).
# Exit 0 on PASS. Non-goals: learned classifier · quality cascade · live provider keys.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/llm-gateway-router.md"
DESIGN="$ROOT/services/llm-gateway/DESIGN.md"
RS_ROUTER="$ROOT/services/llm-gateway/src/router.rs"
RS_LIB="$ROOT/services/llm-gateway/src/lib.rs"
CM="$ROOT/deploy/k8s/llm-gateway/providers-configmap.yaml"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$RS_ROUTER" ]] || fail "missing Rust router.rs"
[[ -f "$RS_LIB" ]] || fail "missing Rust lib.rs"
[[ -f "$CM" ]] || fail "missing $CM"

grep -Eq 'aura-auto|AUTO_MODEL|resolve_route|score_prompt' "$RS_ROUTER" \
  || fail "router.rs must export aura-auto resolve_route"
grep -Eq 'resolve_route|route_tier|aura\.route|routing' "$RS_LIB" \
  || fail "Rust gateway must wire resolve_route + route meta"
grep -Eq 'impl ModelRouter for AuraModelRouter' "$ROOT/services/llm-gateway/src/nopsy_pipe.rs" \
  || fail "Aura must implement nopsy-common ModelRouter"
grep -Eq 'impl EndpointRouter for AuraEndpointRouter' "$ROOT/services/llm-gateway/src/nopsy_pipe.rs" \
  || fail "Aura must implement nopsy-common EndpointRouter"
if grep -q 'nopsy-route' "$ROOT/services/llm-gateway/Cargo.toml" "$ROOT/Cargo.lock"; then
  fail "Aura must not consume nopsy-route"
fi

grep -q 'routing' "$CM" || fail "ConfigMap must include routing.tiers"
grep -Eq 'simple|medium|complex' "$CM" || fail "ConfigMap routing must name tiers"

grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eq 'aura-auto|휴리스틱|heuristic' "$DOC" || fail "doc must describe aura-auto heuristic"
grep -q 'llm-gateway-router.md' "$DESIGN" || fail "DESIGN must link llm-gateway-router.md"
grep -Eq 'router\.rs|aura-auto|콘텐츠 라우팅' "$DESIGN" \
  || fail "DESIGN must mention router / aura-auto"

grep -Eq 'llm-gateway-router\.md|콘텐츠 라우팅|aura-auto' "$ARCH" \
  || fail "ARCHITECTURE must link content router"
grep -Eq '\[x\].*콘텐츠 라우터|\[x\].*llm-gateway-router|\[x\].*aura-auto' "$ROADMAP" \
  || fail "ROADMAP content-router checkbox must be [x]"
grep -q 'check-llm-gateway-router' "$SETUP" \
  || fail "SETUP must name check-llm-gateway-router.sh"
grep -Eq 'llm-gateway-router|콘텐츠 라우터|aura-auto' "$AGENTS" \
  || fail "AGENTS must mention content router"

(cd "$ROOT" && cargo test -p aura-llm-gateway --quiet) || fail "cargo test -p aura-llm-gateway failed"

ok "llm-gateway aura-auto heuristic content router"
echo "check-llm-gateway-router: PASS"
