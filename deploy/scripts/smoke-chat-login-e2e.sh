#!/usr/bin/env bash
# Chat login E2E: unit gates + optional live login → GET /v1/sources with user JWT.
# Usage:
#   bash deploy/scripts/smoke-chat-login-e2e.sh
#   AURA_CHAT_LOGIN_E2E_LIVE=1 bash deploy/scripts/smoke-chat-login-e2e.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-authn-edge.sh"
node "$ROOT/services/control/principal-hmac.selftest.js"
ok "unit gates"

if [[ "${AURA_CHAT_LOGIN_E2E_LIVE:-0}" != "1" ]]; then
  ok "smoke-chat-login-e2e (unit only; set AURA_CHAT_LOGIN_E2E_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need python3
need docker

TENANT="${AURA_SMOKE_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
USER="${AURA_SMOKE_USERNAME:-acl-admin-smoke}"
PASS="${AURA_SMOKE_PASSWORD:-SmokePass1!}"
PRINCIPAL="${AURA_SMOKE_PRINCIPAL_ID:-acl-admin-smoke}"
ADMIN="${AURA_ADMIN_BEARER:-ops-dev-token}"

echo "== build/deploy control-admin:local (HMAC dual auth) =="
docker build -f "$ROOT/services/control/Dockerfile" -t aura/control-admin:local "$ROOT"
kubectl apply -k "$ROOT/deploy/k8s/control-admin" >/dev/null
kubectl -n "$NS" set image deploy/aura-control-admin control-admin=aura/control-admin:local
kubectl -n "$NS" rollout restart deploy/aura-control-admin
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s
kubectl -n "$NS" wait --for=condition=available deploy/aura-control-admin --timeout=120s >/dev/null
# Drain terminating endpoints so nginx does not hit old pods without HMAC dual auth.
for i in $(seq 1 60); do
  term="$(kubectl -n "$NS" get pods -l app.kubernetes.io/name=aura-control-admin \
    -o json 2>/dev/null | python3 -c 'import sys,json; d=json.load(sys.stdin); print(sum(1 for i in d.get("items",[]) if i.get("metadata",{}).get("deletionTimestamp")))' 2>/dev/null || echo 0)"
  [[ "$term" == "0" ]] && break
  sleep 0.5
  [[ "$i" -eq 60 ]] && echo "WARN: terminating pods still present (term=$term)" >&2
done
ok "control-admin"

kubectl -n "$NS" get deploy aura-auth >/dev/null 2>&1 || fail "aura-auth missing"
kubectl -n "$NS" rollout status deploy/aura-auth --timeout=120s

PF_LOG="$(mktemp)"
cleanup() {
  kill "${PF_AUTH:-}" "${PF_UI:-}" 2>/dev/null || true
}
trap cleanup EXIT

kubectl -n "$NS" port-forward svc/aura-auth 18180:8080 >"$PF_LOG" 2>&1 &
PF_AUTH=$!
kubectl -n "$NS" port-forward svc/aura-admin-ui 18181:8080 >>"$PF_LOG" 2>&1 &
PF_UI=$!

for i in $(seq 1 40); do
  if curl -sf http://127.0.0.1:18180/healthz >/dev/null \
    && curl -sf http://127.0.0.1:18181/healthz >/dev/null 2>/dev/null; then
    break
  fi
  # admin-ui may not expose /healthz — accept nginx root or /chat/
  if curl -sf http://127.0.0.1:18180/healthz >/dev/null \
    && grep -Eq '200|301|302|304' <<<"$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18181/chat/)"; then
    break
  fi
  sleep 0.5
  [[ "$i" -eq 40 ]] && fail "port-forward timeout: $(cat "$PF_LOG")"
done
ok "port-forward"

# Ensure local user exists (idempotent admin upsert)
curl -sf -X PUT http://127.0.0.1:18180/auth/users \
  -H "Authorization: Bearer ${ADMIN}" \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"${USER}\",\"principal_id\":\"${PRINCIPAL}\",\"password\":\"${PASS}\"}" \
  >/dev/null || fail "auth upsert failed"
ok "upsert ${USER}"

LOGIN="$(curl -sf -X POST http://127.0.0.1:18180/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"${USER}\",\"password\":\"${PASS}\"}")" \
  || fail "login failed"
TOKEN="$(echo "$LOGIN" | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')"
[[ -n "$TOKEN" ]] || fail "empty token"
ok "login"

# Via admin-ui nginx /v1 (same path Chat uses) — must NOT 401
CODE=""
for i in $(seq 1 20); do
  CODE="$(curl -s -o /tmp/aura-login-e2e-sources.json -w '%{http_code}' \
    "http://127.0.0.1:18181/v1/sources?ephemeral=true" \
    -H "Authorization: Bearer ${TOKEN}" \
    -H "x-aura-tenant-id: ${TENANT}" \
    -H "x-aura-principal-id: ${PRINCIPAL}")"
  [[ "$CODE" == "200" ]] && break
  sleep 0.5
done
[[ "$CODE" == "200" ]] || fail "GET /v1/sources expected 200 got ${CODE}: $(cat /tmp/aura-login-e2e-sources.json)"
ok "GET /v1/sources via admin-ui with user JWT → 200"

# Ops-only path must 403 for user JWT
CODE403="$(curl -s -o /tmp/aura-login-e2e-deny.json -w '%{http_code}' \
  "http://127.0.0.1:18181/v1/principals" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "x-aura-tenant-id: ${TENANT}" \
  -H "x-aura-principal-id: ${PRINCIPAL}")"
[[ "$CODE403" == "403" ]] || fail "GET /v1/principals expected 403 got ${CODE403}"
ok "user JWT denied on /v1/principals"

echo "smoke-chat-login-e2e: PASS (live)"
