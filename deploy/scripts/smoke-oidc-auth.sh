#!/usr/bin/env bash
# OIDC edge unit gates + optional live exchange against aura-auth.
# Usage:
#   bash deploy/scripts/smoke-oidc-auth.sh
#   AURA_OIDC_SMOKE_LIVE=1 bash deploy/scripts/smoke-oidc-auth.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-authn-oidc.sh"
bash "$ROOT/deploy/scripts/check-chat-authn-edge.sh"

if [[ "${AURA_OIDC_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-oidc-auth (unit only; set AURA_OIDC_SMOKE_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need python3
need docker

GATE="${AURA_OIDC_EXCHANGE_SECRET:-oidc-exchange-smoke}"
echo "== build/deploy aura-auth:local (oidc exchange enabled) =="
docker build -f "$ROOT/services/auth/Dockerfile" -t aura/auth:local "$ROOT"
kubectl -n "$NS" set image deploy/aura-auth auth=aura/auth:local
kubectl -n "$NS" set env deploy/aura-auth \
  AURA_AUTH_MODE=oidc \
  AURA_OIDC_EXCHANGE_SECRET="$GATE" \
  AURA_OIDC_EXCHANGE_ALWAYS=1
kubectl -n "$NS" rollout restart deploy/aura-auth
kubectl -n "$NS" rollout status deploy/aura-auth --timeout=180s
ok "aura-auth"

# Ensure oauth2-proxy manifests exist (replicas may stay 0)
kubectl apply -k "$ROOT/deploy/k8s/oauth2-proxy" >/dev/null
ok "oauth2-proxy manifests"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-auth 18088:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup() { kill "$PF_PID" 2>/dev/null || true; }
trap cleanup EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18088/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "auth healthz timeout"
done

MODE="$(curl -sf http://127.0.0.1:18088/auth/mode)"
echo "$MODE" | grep -q '"mode":"oidc"\|"mode": "oidc"' || fail "mode: $MODE"
echo "$MODE" | grep -q 'oidc_exchange' || fail "mode missing exchange: $MODE"
ok "mode"

TENANT="11111111-1111-1111-1111-111111111111"
EX="$(curl -sf -X POST http://127.0.0.1:18088/auth/oidc/exchange \
  -H "content-type: application/json" \
  -H "x-aura-oidc-gate: $GATE" \
  -d "{\"tenant_id\":\"$TENANT\",\"principal_id\":\"oidc-smoke\",\"email\":\"s@example.com\",\"groups\":[\"eng\"]}")"
TOKEN="$(echo "$EX" | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')"
[[ -n "$TOKEN" ]] || fail "empty token: $EX"
ok "exchange"

BAD="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18088/auth/oidc/exchange \
  -H "content-type: application/json" \
  -H "x-aura-oidc-gate: wrong" \
  -d "{\"tenant_id\":\"$TENANT\",\"principal_id\":\"x\"}")"
[[ "$BAD" == "401" ]] || fail "expected 401 gate fail got $BAD"
ok "bad gate → 401"

# Header-only exchange (nginx auth_request shape)
EX2="$(curl -sf -X POST http://127.0.0.1:18088/auth/oidc/exchange \
  -H "x-aura-oidc-gate: $GATE" \
  -H "x-aura-tenant-id: $TENANT" \
  -H "x-auth-request-user: hdr-user")"
echo "$EX2" | grep -q 'hdr-user' || fail "header exchange: $EX2"
ok "header claims"

echo "smoke-oidc-auth: PASS (live)"
