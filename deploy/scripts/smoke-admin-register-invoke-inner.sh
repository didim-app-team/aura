#!/usr/bin/env sh
# In-cluster: GET sources (admin + nginx) · POST invoke via nginx /agent/ · optional direct Gateway.
# Env: ADMIN_BASE UI_BASE GATEWAY_BASE BEARER TENANT PRINCIPAL AGENT VERSION
set -eu

ADMIN_BASE="${ADMIN_BASE:-http://aura-control-admin.aura.svc.cluster.local:8080}"
UI_BASE="${UI_BASE:-http://aura-admin-ui.aura.svc.cluster.local:8080}"
GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.aura.svc.cluster.local:8080}"
BEARER="${AURA_ADMIN_BEARER:-ops-dev-token}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
PRINCIPAL="${AURA_PRINCIPAL_ID:-smoke-principal-a}"
AGENT="${AURA_SMOKE_AGENT:-research-agent}"
VERSION="${AURA_SMOKE_AGENT_VERSION:-1-nodejs}"

fail() { echo "FAIL: $*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || fail "need curl"

echo "== GET control-admin /v1/sources =="
src_code=$(curl -sS -o /tmp/reg-src.json -w '%{http_code}' \
  "$ADMIN_BASE/v1/sources?kind=agent&status=active" \
  -H "authorization: Bearer $BEARER" \
  -H "X-Aura-Tenant-Id: $TENANT" \
  || true)
echo "SOURCES_HTTP=$src_code"
cat /tmp/reg-src.json
echo
[ "$src_code" = "200" ] || fail "sources want 200 got $src_code"
grep -q "$AGENT" /tmp/reg-src.json || fail "active sources missing $AGENT"
echo "OK_SOURCES_ADMIN"

echo "== GET admin-ui nginx /v1/sources =="
ui_code=$(curl -sS -o /tmp/reg-ui-src.json -w '%{http_code}' \
  "$UI_BASE/v1/sources?kind=agent&status=active" \
  -H "authorization: Bearer $BEARER" \
  -H "X-Aura-Tenant-Id: $TENANT" \
  || true)
echo "UI_SOURCES_HTTP=$ui_code"
[ "$ui_code" = "200" ] || fail "ui sources want 200 got $ui_code"
grep -q "$AGENT" /tmp/reg-ui-src.json || fail "ui sources missing $AGENT"
echo "OK_SOURCES_UI"

echo "== POST nginx /agent/v1/agent/invoke =="
inv_code=$(curl -sS -o /tmp/reg-inv.json -w '%{http_code}' \
  -X POST "$UI_BASE/agent/v1/agent/invoke" \
  -H "content-type: application/json" \
  -H "X-Aura-Tenant-Id: $TENANT" \
  -H "X-Aura-Principal-Id: $PRINCIPAL" \
  -d "{\"agent\":\"$AGENT\",\"version\":\"$VERSION\",\"input\":{\"text\":\"smoke-admin-register\"},\"session_id\":\"smoke-admin-reg\",\"stream\":true}" \
  || true)
echo "INVOKE_HTTP=$inv_code"
cat /tmp/reg-inv.json
echo
[ "$inv_code" = "202" ] || fail "nginx invoke want 202 got $inv_code"
grep -q 'run_id' /tmp/reg-inv.json || fail "missing run_id"
echo "OK_INVOKE_NGINX_202"

# Direct Gateway sanity (same agent)
gw_code=$(curl -sS -o /tmp/reg-gw.json -w '%{http_code}' \
  -X POST "$GATEWAY_BASE/v1/agent/invoke" \
  -H "content-type: application/json" \
  -H "X-Aura-Tenant-Id: $TENANT" \
  -H "X-Aura-Principal-Id: $PRINCIPAL" \
  -d "{\"agent\":\"$AGENT\",\"version\":\"$VERSION\",\"input\":{\"text\":\"smoke-admin-register-gw\"},\"session_id\":\"smoke-admin-reg-gw\",\"stream\":true}" \
  || true)
[ "$gw_code" = "202" ] || fail "gateway invoke want 202 got $gw_code"
echo "OK_INVOKE_GATEWAY_202"
echo "INNER_PASS"
