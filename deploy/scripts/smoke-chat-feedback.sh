#!/usr/bin/env bash
# Feedback unit gates + optional live upsert/list/clear against control-admin.
# Usage:
#   bash deploy/scripts/smoke-chat-feedback.sh
#   AURA_CHAT_FEEDBACK_SMOKE_LIVE=1 bash deploy/scripts/smoke-chat-feedback.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-feedback.sh"

if [[ "${AURA_CHAT_FEEDBACK_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-chat-feedback (unit only; set AURA_CHAT_FEEDBACK_SMOKE_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need python3
need docker

PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
POD="aura-fb-ddl-$$"
cleanup() { kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT

kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$ROOT/deploy/sql/control_chat_feedback.sql" "$POD:/tmp/control_chat_feedback.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_chat_feedback.sql
ok "DDL"

echo "== build/deploy control-admin:local =="
docker build -f "$ROOT/services/control/Dockerfile" -t aura/control-admin:local "$ROOT"
kubectl -n "$NS" set image deploy/aura-control-admin control-admin=aura/control-admin:local
kubectl -n "$NS" rollout restart deploy/aura-control-admin
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s
ok "control-admin"

TENANT="11111111-1111-4111-8111-111111111111"
PRINCIPAL="fb-smoke-user"
SID="fb-smoke-sess"
MID="fb-smoke-msg-1"

TOKEN="${AURA_ADMIN_BEARER:-}"
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(kubectl -n "$NS" get deploy aura-control-admin -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{"="}{.value}{"\n"}{end}' \
    | awk -F= '$1=="AURA_ADMIN_BEARER"{print $2; exit}')"
fi
TOKEN="${TOKEN:-ops-dev-token}"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-control-admin 18085:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18085/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "control-admin healthz timeout"
done

H=(-H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL" -H "content-type: application/json")
PUT="$(curl -sf -X PUT "http://127.0.0.1:18085/v1/feedback" "${H[@]}" \
  -d "{\"session_id\":\"$SID\",\"message_id\":\"$MID\",\"rating\":\"up\",\"run_id\":\"run-1\",\"agent_name\":\"demo\",\"agent_version\":\"1.0.0\"}")"
echo "$PUT" | grep -q '"rating":"up"\|"rating": "up"' || fail "upsert: $PUT"
ok "upsert"

LIST="$(curl -sf "http://127.0.0.1:18085/v1/feedback?session_id=$SID" \
  -H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL")"
echo "$LIST" | grep -q "$MID" || fail "list missing: $LIST"
ok "list"

curl -sf -X DELETE "http://127.0.0.1:18085/v1/feedback/$MID" \
  -H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL" >/dev/null
LIST2="$(curl -sf "http://127.0.0.1:18085/v1/feedback?session_id=$SID" \
  -H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL")"
echo "$LIST2" | grep -q "$MID" && fail "still listed: $LIST2"
ok "clear"

echo "smoke-chat-feedback: PASS (live)"
