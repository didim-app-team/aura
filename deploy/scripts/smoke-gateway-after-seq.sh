#!/usr/bin/env bash
# Lab: Gateway SSE after_seq replay (in-cluster DNS · port-forward 금지).
# Static only: SMOKE_GATEWAY_AFTER_SEQ_STATIC=1
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
DOC="$ROOT/deploy/docs/gateway-agent-invoke-e2e.md"
SUITE="$ROOT/deploy/docs/lab-e2e-suite.md"
INNER="$ROOT/deploy/scripts/smoke-gateway-after-seq-inner.sh"
GW_DEPLOY="${GW_DEPLOY:-aura-gateway}"
GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.${NS}.svc.cluster.local:8080}"
CURL_IMAGE="${SMOKE_GATEWAY_CURL_IMAGE:-curlimages/curl:8.5.0}"
POD=""

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

echo "== 0/2 static (doc + inner) =="
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SUITE" ]] || fail "missing $SUITE"
[[ -f "$INNER" ]] || fail "missing $INNER"
grep -q 'after_seq' "$DOC" || fail "e2e doc must describe after_seq"
grep -q 'smoke-gateway-after-seq' "$SUITE" || fail "suite doc must name after_seq smoke"
grep -q 'AFTER_SEQ_K\|after_seq' "$INNER" || fail "inner must exercise after_seq"
grep -q 'OK_AFTER_SEQ_REPLAY' "$INNER" || fail "inner must emit OK_AFTER_SEQ_REPLAY"
ok "doc + inner contract markers"

if [[ "${SMOKE_GATEWAY_AFTER_SEQ_STATIC:-}" == "1" ]]; then
  echo
  echo "smoke-gateway-after-seq: PASS (static only)"
  exit 0
fi

need kubectl
[[ -x "$INNER" ]] || chmod +x "$INNER"

cleanup() {
  if [[ -n "${POD:-}" ]]; then
    kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "== 1/2 cluster Gateway Ready =="
kubectl -n "$NS" rollout status "deploy/$GW_DEPLOY" --timeout=120s \
  || fail "deploy/$GW_DEPLOY not Ready"
ok "deploy/$GW_DEPLOY Ready · base=$GATEWAY_BASE"

POD="aura-smoke-gw-after-seq-$$"
kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image="$CURL_IMAGE" \
  --command -- sleep 3600 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=60s >/dev/null
kubectl -n "$NS" cp "$INNER" "$POD:/tmp/smoke-gateway-after-seq-inner.sh"
kubectl -n "$NS" cp "$ROOT/deploy/scripts/smoke-tool-result.sh" "$POD:/tmp/smoke-tool-result.sh"

echo "== 2/2 in-cluster after_seq =="
TOKEN="$(bash "$ROOT/deploy/scripts/mint-user-token.sh" "${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}" "${AURA_PRINCIPAL_ID:-smoke-principal-a}")"
OUT=$(kubectl -n "$NS" exec "$POD" -- \
  env GATEWAY_BASE="$GATEWAY_BASE" \
      AURA_TENANT_ID="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}" \
      AURA_USER_TOKEN="$TOKEN" \
      AURA_SMOKE_AGENT="${AURA_SMOKE_AGENT:-research-agent}" \
      AURA_SMOKE_AGENT_VERSION="${AURA_SMOKE_AGENT_VERSION:-${SCAFFOLD_VERSION:-1}-nodejs}" \
      AURA_SMOKE_TOOL_VERSION="${AURA_SMOKE_TOOL_VERSION:-${SCAFFOLD_VERSION:-1}}" \
  sh /tmp/smoke-gateway-after-seq-inner.sh)
printf '%s\n' "$OUT"

grep -q OK_INVOKE_202 <<<"$OUT" || fail "missing OK_INVOKE_202"
grep -q OK_SSE_PASS1 <<<"$OUT" || fail "missing OK_SSE_PASS1"
grep -q OK_AFTER_SEQ_REPLAY <<<"$OUT" || fail "missing OK_AFTER_SEQ_REPLAY"
grep -q INNER_PASS <<<"$OUT" || fail "missing INNER_PASS"

ok "after_seq replay verified"
echo
echo "smoke-gateway-after-seq: PASS"
