#!/usr/bin/env bash
# Orbstack lab critical-path E2E orchestrator (A–D). Fail-fast.
# Static: SMOKE_LAB_E2E_STATIC=1
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
DOC="$ROOT/deploy/docs/lab-e2e-suite.md"
SCRIPTS="$ROOT/deploy/scripts"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
stage() { echo; echo "======== STAGE $* ========"; }

echo "== static contract =="
[[ -f "$DOC" ]] || fail "missing $DOC"
for s in \
  smoke-admin-register-invoke.sh \
  smoke-memory-inject-e2e.sh \
  smoke-gateway-agent-invoke.sh \
  smoke-gateway-after-seq.sh
do
  [[ -f "$SCRIPTS/$s" ]] || fail "missing $SCRIPTS/$s"
done
ok "suite scripts present"

if [[ "${SMOKE_LAB_E2E_STATIC:-}" == "1" ]]; then
  SMOKE_ADMIN_REGISTER_INVOKE_STATIC=1 bash "$SCRIPTS/smoke-admin-register-invoke.sh"
  SMOKE_MEMORY_INJECT_E2E_STATIC=1 bash "$SCRIPTS/smoke-memory-inject-e2e.sh"
  SMOKE_GATEWAY_AGENT_INVOKE_STATIC=1 bash "$SCRIPTS/smoke-gateway-agent-invoke.sh"
  SMOKE_GATEWAY_AFTER_SEQ_STATIC=1 bash "$SCRIPTS/smoke-gateway-after-seq.sh"
  echo
  echo "smoke-lab-e2e: PASS (static only)"
  exit 0
fi

command -v kubectl >/dev/null 2>&1 || fail "need kubectl"

stage "0 Ready"
for d in \
  aura-gateway \
  aura-nats-rpc-bridge \
  aura-nats-task-bridge \
  aura-control-admin \
  aura-memory-capture \
  aura-memory-recall \
  aura-admin-ui
do
  kubectl -n "$NS" get deploy "$d" >/dev/null 2>&1 || fail "missing deploy/$d"
  kubectl -n "$NS" rollout status "deploy/$d" --timeout=180s || fail "deploy/$d not Ready"
done
ok "core deployments Ready"

stage "1 D register→sources→invoke"
bash "$SCRIPTS/smoke-admin-register-invoke.sh"
ok "stage D"

stage "2 B memory inject"
bash "$SCRIPTS/smoke-memory-inject-e2e.sh"
ok "stage B"

stage "3 invoke AG-UI"
# Scaffolds already registered in stage D
bash "$SCRIPTS/smoke-gateway-agent-invoke.sh"
ok "stage invoke"

stage "4 C after_seq"
bash "$SCRIPTS/smoke-gateway-after-seq.sh"
ok "stage C"

echo
echo "smoke-lab-e2e: PASS"
