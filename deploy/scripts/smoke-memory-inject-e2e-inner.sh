#!/usr/bin/env sh
# In-cluster: recall HTTP + Gateway invoke; expect mem:MARKER in SSE.
# Env: GATEWAY_BASE RECALL_BASE TENANT MARKER SESSION PRINCIPAL AGENT VERSION
set -eu

GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.aura.svc.cluster.local:8080}"
RECALL_BASE="${RECALL_BASE:-http://aura-memory-recall.aura.svc.cluster.local:8080}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
PRINCIPAL="${AURA_PRINCIPAL_ID:-smoke-principal-a}"
MARKER="${AURA_INJECT_MARKER:?MARKER required}"
SESSION="${AURA_INJECT_SESSION:-smoke-inject-session}"
AGENT="${AURA_SMOKE_AGENT:-research-agent}"
VERSION="${AURA_SMOKE_AGENT_VERSION:-1-nodejs}"

fail() { echo "FAIL: $*" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || fail "need curl"

echo "== recall HTTP =="
rec_code=$(curl -sS -o /tmp/inj-recall.json -w '%{http_code}' \
  -X POST "$RECALL_BASE/rpc" \
  -H "content-type: application/json" \
  -d "{\"tenant_id\":\"$TENANT\",\"session_id\":\"$SESSION\",\"query\":\"$MARKER\"}" \
  || true)
echo "RECALL_HTTP=$rec_code"
cat /tmp/inj-recall.json
echo
[ "$rec_code" = "200" ] || fail "recall want 200 got $rec_code"
grep -q "$MARKER" /tmp/inj-recall.json || fail "recall items missing marker $MARKER"
echo "OK_RECALL_MARKER"

echo "== Gateway invoke (inject) =="
inv_code=$(curl -sS -o /tmp/inj-inv.json -w '%{http_code}' \
  -X POST "$GATEWAY_BASE/v1/agent/invoke" \
  -H "content-type: application/json" \
  -H "X-Aura-Tenant-Id: $TENANT" \
  -H "X-Aura-Principal-Id: $PRINCIPAL" \
  -d "{\"agent\":\"$AGENT\",\"version\":\"$VERSION\",\"input\":{\"text\":\"$MARKER\"},\"session_id\":\"$SESSION\",\"stream\":true}" \
  || true)
[ "$inv_code" = "202" ] || fail "invoke want 202 got $inv_code"
run_id=$(sed -n 's/.*"run_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' /tmp/inj-inv.json | head -1)
[ -n "$run_id" ] || fail "missing run_id"
echo "RUN_ID=$run_id"
echo "OK_INVOKE_202"

rm -f /tmp/inj-sse.txt
curl -sS -N --max-time 90 \
  "$GATEWAY_BASE/v1/runs/$run_id/events" \
  -H "X-Aura-Tenant-Id: $TENANT" \
  -H "X-Aura-Principal-Id: $PRINCIPAL" \
  -H "Accept: text/event-stream" \
  > /tmp/inj-sse.txt || true
cat /tmp/inj-sse.txt
echo
grep -q "mem:" /tmp/inj-sse.txt || fail "SSE missing mem: inject evidence"
grep -q "$MARKER" /tmp/inj-sse.txt || fail "SSE missing marker $MARKER"
grep -Eq 'RUN_FINISHED|run\.completed' /tmp/inj-sse.txt || fail "SSE missing terminal"
echo "OK_INJECT_MEM"
echo "INNER_PASS"
