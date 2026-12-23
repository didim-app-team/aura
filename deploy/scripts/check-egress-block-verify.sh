#!/usr/bin/env bash
# V3.3 gate: sandbox egress NP manifests + offline simulator (no cluster required).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/egress-block-verify.md"
NP="$ROOT/deploy/k8s/sandbox-egress/networkpolicy-sandbox-egress.yaml"
KUST="$ROOT/deploy/k8s/sandbox-egress/kustomization.yaml"
RC="$ROOT/deploy/k8s/sandbox-egress/runtimeclass-gvisor.yaml"
EVAL="$ROOT/services/sandbox-egress/evaluate-egress.js"
EVAL_TEST="$ROOT/services/sandbox-egress/evaluate-egress.selftest.js"
ALLOW="$ROOT/services/mcp-invoke/nodejs/egress-allowlist.js"
ALLOW_TEST="$ROOT/services/mcp-invoke/nodejs/egress-allowlist.selftest.js"
ISOLATION_DOC="$ROOT/deploy/docs/mcp-bundle-isolation.md"
ISOLATION_SH="$ROOT/deploy/scripts/check-mcp-bundle-isolation.sh"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
DESIGN="$ROOT/services/mcp-invoke/DESIGN.md"
SETUP="$ROOT/deploy/SETUP.md"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$NP" ]] || fail "missing $NP"
[[ -f "$KUST" ]] || fail "missing $KUST"
[[ -f "$RC" ]] || fail "missing $RC"
[[ -f "$EVAL" ]] || fail "missing $EVAL"
[[ -f "$ALLOW" ]] || fail "missing $ALLOW"

DIR="$ROOT/deploy/k8s/sandbox-egress"
for f in "$DIR"/networkpolicy-*.yaml; do
  grep -q "$(basename "$f")" "$KUST" || fail "kustomization must include $(basename "$f")"
  grep -q '^  namespace: default$' "$f" || fail "$(basename "$f") must target the Function namespace"
  grep -q '^  podSelector: {}$' "$f" || fail "$(basename "$f") must cover every pod"
done
if grep -q '^namespace:' "$KUST"; then fail "kustomization must not move the policies out of default"; fi
if grep -l '0.0.0.0/0' "$DIR"/networkpolicy-*.yaml | grep -v 'networkpolicy-external-https.yaml'; then
  fail "only the temporary external-https file may open public addresses"
fi
for env in aura-nodejs-async aura-nodejs-sync aura-python-async aura-python-sync; do
  for want in 'runAsNonRoot: true' 'allowPrivilegeEscalation: false' 'drop: \["ALL"\]' 'type: RuntimeDefault'; do
    grep -q "$want" "$ROOT/deploy/k8s/runtime-envs/$env.yaml" || fail "$env must set $want"
  done
done
grep -q 'handler: runsc' "$RC" || fail "RuntimeClass gvisor must use runsc"

grep -q 'egress-block-verify' "$ISOLATION_DOC" || fail "mcp-bundle-isolation must link egress-block-verify"
grep -q '후속 child.*Egress 차단' "$ISOLATION_DOC" && fail "mcp-bundle-isolation must drop 후속-only egress note" || true

[[ -f "$ARCH" ]] || fail "missing $ARCH"
grep -q 'egress-block-verify' "$ARCH" || fail "ARCHITECTURE must reference egress-block-verify"

[[ -f "$ROADMAP" ]] || fail "missing $ROADMAP"
grep -Eq '\[x\].*Egress 차단 검증' "$ROADMAP" || fail "ROADMAP egress verify checkbox must be [x]"

[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
grep -q 'egress-block-verify\|check-egress-block-verify' "$DESIGN" || fail "mcp-invoke DESIGN must link egress verify"

[[ -f "$SETUP" ]] || fail "missing $SETUP"
grep -q 'check-egress-block-verify' "$SETUP" || fail "SETUP must name check-egress-block-verify.sh"

[[ -f "$AGENTS" ]] || fail "missing $AGENTS"
grep -q 'check-egress-block-verify\|egress-block-verify' "$AGENTS" || fail "AGENTS must mention egress-block-verify"

node "$EVAL_TEST" || fail "evaluate-egress.selftest.js failed"
node "$ALLOW_TEST" || fail "egress-allowlist.selftest.js failed"

bash "$ISOLATION_SH" || fail "check-mcp-bundle-isolation.sh must stay green"

ok "sandbox egress NP + offline simulator"
echo "check-egress-block-verify: PASS"
