#!/usr/bin/env sh
# In-cluster: invoke → collect SSE seq → reconnect with after_seq=K · assert replay filter.
# Env: GATEWAY_BASE AURA_TENANT_ID AURA_USER_TOKEN
#      AURA_SMOKE_AGENT AURA_SMOKE_AGENT_VERSION
set -eu

GATEWAY_BASE="${GATEWAY_BASE:-http://aura-gateway.aura.svc.cluster.local:8080}"
TENANT="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
TOKEN="${AURA_USER_TOKEN:?mint-user-token.sh}"
AGENT="${AURA_SMOKE_AGENT:-research-agent}"
VERSION="${AURA_SMOKE_AGENT_VERSION:-1-nodejs}"
TOOL_VERSION="${AURA_SMOKE_TOOL_VERSION:-1}"

fail() { echo "FAIL: $*" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || fail "need curl"

echo "== POST invoke (after_seq fixture) =="
inv_code=$(curl -sS -o /tmp/as-inv.json -w '%{http_code}' \
  -X POST "$GATEWAY_BASE/v1/agent/invoke" \
  -H "content-type: application/json" \
  -H "authorization: Bearer $TOKEN" \
  -d "{\"agent\":\"$AGENT\",\"version\":\"$VERSION\",\"input\":{\"text\":\"smoke-after-seq\",\"tool\":{\"name\":\"weather\",\"server\":\"weather\",\"version\":\"$TOOL_VERSION\",\"runtime\":\"python\",\"arguments\":{\"latitude\":37.57,\"longitude\":126.98}}},\"session_id\":\"smoke-after-seq\",\"stream\":true}" \
  || true)
[ "$inv_code" = "202" ] || fail "invoke want 202 got $inv_code"
run_id=$(sed -n 's/.*"run_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' /tmp/as-inv.json | head -1)
[ -n "$run_id" ] || fail "missing run_id"
echo "RUN_ID=$run_id"
echo "OK_INVOKE_202"

echo "== SSE pass 1 (full) =="
rm -f /tmp/as-sse1.txt
curl -sS -N --max-time 90 \
  "$GATEWAY_BASE/v1/runs/$run_id/events" \
  -H "authorization: Bearer $TOKEN" \
  -H "Accept: text/event-stream" \
  > /tmp/as-sse1.txt || true
cat /tmp/as-sse1.txt
echo
grep -Eq '"seq"[[:space:]]*:[[:space:]]*[0-9]+' /tmp/as-sse1.txt || fail "pass1 missing seq"
grep -Eq 'RUN_FINISHED|run\.completed' /tmp/as-sse1.txt || fail "pass1 missing terminal"
sh /tmp/smoke-tool-result.sh /tmp/as-sse1.txt || fail "the weather tool did not succeed"

# Extract max seq and pick K = floor(max/2) or max-1 (at least 0).
max_seq=$(grep -oE '"seq"[[:space:]]*:[[:space:]]*[0-9]+' /tmp/as-sse1.txt \
  | grep -oE '[0-9]+$' | sort -n | tail -1)
[ -n "$max_seq" ] || fail "could not parse max seq"
if [ "$max_seq" -le 1 ]; then
  K=0
else
  K=$((max_seq / 2))
  if [ "$K" -ge "$max_seq" ]; then
    K=$((max_seq - 1))
  fi
fi
echo "MAX_SEQ=$max_seq AFTER_SEQ_K=$K"
echo "OK_SSE_PASS1"

echo "== SSE pass 2 after_seq=$K =="
rm -f /tmp/as-sse2.txt
curl -sS -N --max-time 30 \
  "$GATEWAY_BASE/v1/runs/$run_id/events?after_seq=$K" \
  -H "authorization: Bearer $TOKEN" \
  -H "Accept: text/event-stream" \
  > /tmp/as-sse2.txt || true
cat /tmp/as-sse2.txt
echo

# No event with seq <= K (parse data lines).
bad=0
for s in $(grep -oE '"seq"[[:space:]]*:[[:space:]]*[0-9]+' /tmp/as-sse2.txt | grep -oE '[0-9]+$' || true); do
  if [ "$s" -le "$K" ]; then
    echo "FAIL: replay included seq=$s <= K=$K" >&2
    bad=1
  fi
done
[ "$bad" = "0" ] || fail "after_seq replay leaked seq <= K"

grep -Eq '"seq"[[:space:]]*:[[:space:]]*[0-9]+|RUN_FINISHED|run\.completed' /tmp/as-sse2.txt \
  || fail "pass2 empty — expected seq > K and/or terminal from buffer"
echo "OK_AFTER_SEQ_REPLAY"
echo "INNER_PASS"
