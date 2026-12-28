#!/usr/bin/env bash
# Lab: register scaffolds → sources active → nginx /agent invoke (no browser).
# Static: SMOKE_ADMIN_REGISTER_INVOKE_STATIC=1
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
SUITE="$ROOT/deploy/docs/lab-e2e-suite.md"
ADMIN_DOC="$ROOT/deploy/docs/admin-ui.md"
CHAT_DOC="$ROOT/deploy/docs/chat-ui.md"
REGISTER="$ROOT/deploy/scripts/register-scaffold-bundles.sh"
INNER="$ROOT/deploy/scripts/smoke-admin-register-invoke-inner.sh"
CURL_IMAGE="${SMOKE_GATEWAY_CURL_IMAGE:-curlimages/curl:8.5.0}"
ADMIN_BASE="${ADMIN_BASE:-http://aura-control-admin.${NS}.svc.cluster.local:8080}"
UI_BASE="${UI_BASE:-http://aura-admin-ui.${NS}.svc.cluster.local:8080}"
GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.${NS}.svc.cluster.local:8080}"
SKIP_REGISTER="${SMOKE_ADMIN_SKIP_REGISTER:-0}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
BEARER="${AURA_ADMIN_BEARER:-ops-dev-token}"
AGENT="${AURA_SMOKE_AGENT:-research-agent}"
AGENT_VERSION="${AURA_SMOKE_AGENT_VERSION:-${SCAFFOLD_VERSION:-3}-nodejs}"
POD=""

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

echo "== 0 static =="
[[ -f "$SUITE" ]] || fail "missing $SUITE"
[[ -f "$REGISTER" ]] || fail "missing $REGISTER"
[[ -f "$INNER" ]] || fail "missing $INNER"
grep -q 'smoke-admin-register-invoke' "$SUITE" || fail "suite must name admin register smoke"
grep -q 'smoke-admin-register-invoke' "$ADMIN_DOC" || fail "admin-ui.md must link register-invoke smoke"
grep -q 'smoke-admin-register-invoke' "$CHAT_DOC" || fail "chat-ui.md must link register-invoke smoke"
grep -q 'OK_SOURCES_ADMIN' "$INNER" || fail "inner must emit OK_SOURCES_ADMIN"
grep -q 'OK_INVOKE_NGINX_202' "$INNER" || fail "inner must emit OK_INVOKE_NGINX_202"
ok "docs + scripts"

if [[ "${SMOKE_ADMIN_REGISTER_INVOKE_STATIC:-}" == "1" ]]; then
  echo "smoke-admin-register-invoke: PASS (static only)"
  exit 0
fi

need kubectl
need python3
[[ -x "$INNER" ]] || chmod +x "$INNER"

cleanup() {
  if [[ -n "${POD:-}" ]]; then
    kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "== 1 Ready =="
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s || fail "control-admin not Ready"
kubectl -n "$NS" rollout status deploy/aura-admin-ui --timeout=180s || fail "admin-ui not Ready"
kubectl -n "$NS" rollout status deploy/aura-gateway --timeout=120s || fail "gateway not Ready"
ok "control-admin · admin-ui · gateway Ready"

POD="aura-smoke-admin-reg-$$"
kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image="$CURL_IMAGE" \
  --command -- sleep 3600 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=60s >/dev/null

# Registered versions never change, so an active one is used as it is. Registering again would only
# compare the lab's zip with today's scaffold and fail once the scaffold moved on.
version_active() {
  local body
  body="$(kubectl -n "$NS" exec "$POD" -- curl -fsS "$ADMIN_BASE/v1/sources/agent/$AGENT" \
    -H "authorization: Bearer $BEARER" -H "X-Aura-Tenant-Id: $TENANT")" || fail "cannot list $AGENT versions"
  python3 -c 'import json, sys
print(any(s["version"] == sys.argv[1] and s["status"] == "active" for s in json.load(sys.stdin)["sources"]))' \
    "$AGENT_VERSION" <<<"$body"
}

if [[ "$SKIP_REGISTER" == "1" ]]; then
  ok "skip register (SMOKE_ADMIN_SKIP_REGISTER=1)"
else
  echo "== 2 register scaffolds =="
  ACTIVE="$(version_active)" || exit 1
  if [[ "$ACTIVE" == "True" ]]; then
    ok "$AGENT@$AGENT_VERSION already active — not registered again"
  elif [[ -n "${SCAFFOLD_VERSION:-}" ]]; then
    bash "$REGISTER" || fail "register-scaffold-bundles failed"
    ok "scaffolds registered"
  else
    fail "$AGENT@$AGENT_VERSION is not active — on a new cluster set SCAFFOLD_VERSION=1"
  fi
fi

echo "== 3 sources + nginx invoke =="
kubectl -n "$NS" cp "$INNER" "$POD:/tmp/smoke-admin-register-invoke-inner.sh"

TOKEN="$(bash "$ROOT/deploy/scripts/mint-user-token.sh" "$TENANT" "${AURA_PRINCIPAL_ID:-smoke-principal-a}")"
OUT=$(kubectl -n "$NS" exec "$POD" -- \
  env ADMIN_BASE="$ADMIN_BASE" UI_BASE="$UI_BASE" GATEWAY_BASE="$GATEWAY_BASE" \
      AURA_ADMIN_BEARER="$BEARER" \
      AURA_TENANT_ID="$TENANT" \
      AURA_USER_TOKEN="$TOKEN" \
      AURA_SMOKE_AGENT="$AGENT" \
      AURA_SMOKE_AGENT_VERSION="$AGENT_VERSION" \
  sh /tmp/smoke-admin-register-invoke-inner.sh)
printf '%s\n' "$OUT"
grep -q OK_SOURCES_ADMIN <<<"$OUT" || fail "missing OK_SOURCES_ADMIN"
grep -q OK_SOURCES_UI <<<"$OUT" || fail "missing OK_SOURCES_UI"
grep -q OK_INVOKE_NGINX_202 <<<"$OUT" || fail "missing OK_INVOKE_NGINX_202"
grep -q INNER_PASS <<<"$OUT" || fail "missing INNER_PASS"

ok "register → sources → invoke"
echo "smoke-admin-register-invoke: PASS"
