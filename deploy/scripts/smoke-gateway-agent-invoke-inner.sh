#!/usr/bin/env sh
# In-cluster probe: Gateway invoke → live AG-UI SSE (tool frames + seq + response) + 403/404.
# Env: GATEWAY_BASE AURA_TENANT_ID AURA_USER_TOKEN AURA_USER_TOKEN_OTHER
#      AURA_SMOKE_AGENT AURA_SMOKE_AGENT_VERSION
set -eu

GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.aura.svc.cluster.local:8080}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
TOKEN="${AURA_USER_TOKEN:?mint-user-token.sh}"
TOKEN_OTHER="${AURA_USER_TOKEN_OTHER:?mint-user-token.sh}"
AGENT="${AURA_SMOKE_AGENT:-research-agent}"
VERSION="${AURA_SMOKE_AGENT_VERSION:-1-nodejs}"
TOOL_VERSION="${AURA_SMOKE_TOOL_VERSION:-1}"

fail() { echo "FAIL: $*" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || fail "need curl"

echo "== healthz =="
hz=$(curl -sS -o /tmp/gw-hz.txt -w '%{http_code}' "$GATEWAY_BASE/healthz" || true)
[ "$hz" = "200" ] || fail "healthz want 200 got $hz"
echo "OK_HEALTHZ"

echo "== POST /v1/agent/invoke (force weather MCP) =="
inv_code=$(curl -sS -o /tmp/gw-inv.json -w '%{http_code}' \
  -X POST "$GATEWAY_BASE/v1/agent/invoke" \
  -H "content-type: application/json" \
  -H "authorization: Bearer $TOKEN" \
  -d "{\"agent\":\"$AGENT\",\"version\":\"$VERSION\",\"input\":{\"text\":\"smoke-e2e-weather\",\"tool\":{\"name\":\"weather\",\"server\":\"weather\",\"version\":\"$TOOL_VERSION\",\"runtime\":\"python\",\"arguments\":{\"latitude\":37.57,\"longitude\":126.98}}},\"session_id\":\"smoke-session\",\"stream\":true}" \
  || true)
echo "INVOKE_HTTP=$inv_code"
cat /tmp/gw-inv.json
echo
[ "$inv_code" = "202" ] || fail "invoke want 202 got $inv_code"
echo "OK_INVOKE_202"

run_id=$(sed -n 's/.*"run_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' /tmp/gw-inv.json | head -1)
[ -n "$run_id" ] || fail "missing run_id"
echo "RUN_ID=$run_id"

subj=$(sed -n 's/.*"stream_subject"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' /tmp/gw-inv.json | head -1)
[ "$subj" = "aura.stream.$run_id" ] || fail "stream_subject want aura.stream.$run_id got ${subj:-empty}"
echo "OK_STREAM_SUBJECT"

echo "== GET /v1/runs/:run_id/events SSE (owner · AG-UI MCP+response) =="
rm -f /tmp/gw-sse.txt
curl -sS -N --max-time 90 \
  "$GATEWAY_BASE/v1/runs/$run_id/events" \
  -H "authorization: Bearer $TOKEN" \
  -H "Accept: text/event-stream" \
  > /tmp/gw-sse.txt || true
echo "--- SSE body ---"
cat /tmp/gw-sse.txt
echo

# AG-UI preferred; legacy Aura frames still accepted (이행기).
grep -Eq 'TOOL_CALL_START|"type"[[:space:]]*:[[:space:]]*"tool\.started"|tool\.started' /tmp/gw-sse.txt \
  || fail "SSE missing TOOL_CALL_START|tool.started (MCP call)"
grep -Eq 'TOOL_CALL_END|TOOL_CALL_RESULT|"type"[[:space:]]*:[[:space:]]*"tool\.finished"|tool\.finished' /tmp/gw-sse.txt \
  || fail "SSE missing TOOL_CALL_END|RESULT|tool.finished (MCP result)"
sh /tmp/smoke-tool-result.sh /tmp/gw-sse.txt || fail "the weather tool did not succeed"
grep -q 'weather' /tmp/gw-sse.txt || fail "SSE missing weather tool marker"
grep -Eq 'RUN_FINISHED|run\.completed|run\.started|RUN_STARTED' /tmp/gw-sse.txt \
  || fail "SSE missing run lifecycle frame"
grep -Eq 'ack:smoke-e2e-weather|"type"[[:space:]]*:[[:space:]]*"token"|TEXT_MESSAGE_CONTENT' /tmp/gw-sse.txt \
  || fail "SSE missing agent response token/ack"
grep -Eq '"seq"[[:space:]]*:[[:space:]]*[0-9]+' /tmp/gw-sse.txt \
  || fail "SSE missing seq field (AG-UI B+)"

# Must not be authorize-only soft-skip JSON.
if grep -q 'stream_pump_deferred_to_canary' /tmp/gw-sse.txt; then
  fail "SSE still authorize-only (stream_pump_deferred) — live pump required"
fi
echo "OK_EVENTS_OWNER"
echo "OK_SSE_MCP_AND_RESPONSE"
echo "OK_SSE_SEQ"

echo "== GET events (other principal) =="
forbid_code=$(curl -sS -o /tmp/gw-forbid.json -w '%{http_code}' \
  "$GATEWAY_BASE/v1/runs/$run_id/events" \
  -H "authorization: Bearer $TOKEN_OTHER" \
  || true)
echo "FORBID_HTTP=$forbid_code"
cat /tmp/gw-forbid.json
echo
[ "$forbid_code" = "403" ] || fail "mismatch principal want 403 got $forbid_code"
grep -q 'principal_forbidden' /tmp/gw-forbid.json || fail "body must be principal_forbidden"
echo "OK_EVENTS_403"

echo "== GET events (unknown run) =="
missing_code=$(curl -sS -o /tmp/gw-missing.json -w '%{http_code}' \
  "$GATEWAY_BASE/v1/runs/00000000-0000-7000-8000-000000000000/events" \
  -H "authorization: Bearer $TOKEN" \
  || true)
echo "MISSING_HTTP=$missing_code"
cat /tmp/gw-missing.json
echo
[ "$missing_code" = "404" ] || fail "unknown run want 404 got $missing_code"
grep -q 'run_not_found' /tmp/gw-missing.json || fail "body must be run_not_found"
echo "OK_EVENTS_404"

echo "INNER_PASS"
