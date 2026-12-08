#!/usr/bin/env bash
# Chat History unit gates + optional live list/rename/hide/hydrate.
# Usage:
#   bash deploy/scripts/smoke-chat-history.sh
#   AURA_CHAT_HISTORY_SMOKE_LIVE=1 bash deploy/scripts/smoke-chat-history.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-history-memory.sh"

if [[ "${AURA_CHAT_HISTORY_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-chat-history (unit only; set AURA_CHAT_HISTORY_SMOKE_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need python3
need docker

SQL="$ROOT/deploy/sql/memory_chat_sessions.sql"
PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
POD="aura-chat-hist-ddl-$$"
cleanup() { kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT

kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$SQL" "$POD:/tmp/memory_chat_sessions.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/memory_chat_sessions.sql
ok "DDL"

echo "== build/deploy memory-recall:local =="
docker build -f "$ROOT/services/memory/Dockerfile.recall" -t aura/memory-recall:local "$ROOT"
kubectl -n "$NS" set image deploy/aura-memory-recall recall=aura/memory-recall:local
kubectl -n "$NS" rollout status deploy/aura-memory-recall --timeout=180s
ok "recall"

TENANT="11111111-1111-1111-1111-111111111111"
PRINCIPAL="chat-hist-user"
SID="chat-hist-sess-1"

kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   SELECT set_config('app.tenant_id', '$TENANT', true);
   INSERT INTO memory_chat_sessions
     (tenant_id, session_id, principal_id, agent_name, agent_version, title, summary)
   VALUES
     ('$TENANT'::uuid, '$SID', '$PRINCIPAL', 'demo', '1.0.0', 'Hello', 'summary about cats')
   ON CONFLICT (tenant_id, session_id) DO UPDATE SET
     title = EXCLUDED.title, summary = EXCLUDED.summary, hidden_at = NULL, updated_at = now();
   COMMIT;"
ok "seed"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-memory-recall 18082:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18082/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "recall healthz timeout"
done

H=(-H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL")
LIST="$(curl -sf "http://127.0.0.1:18082/v1/chat/sessions" "${H[@]}")"
echo "$LIST" | grep -q "$SID" || fail "list missing session: $LIST"
ok "list"

REN="$(curl -sf -X PATCH "http://127.0.0.1:18082/v1/chat/sessions/$SID" "${H[@]}" \
  -H 'content-type: application/json' -d '{"title":"Renamed"}')"
echo "$REN" | grep -q 'Renamed' || fail "rename: $REN"
ok "rename"

HYD="$(curl -sf "http://127.0.0.1:18082/v1/chat/sessions/$SID/hydrate" "${H[@]}")"
echo "$HYD" | grep -q 'summary about cats' || fail "hydrate: $HYD"
ok "hydrate"

curl -sf -X DELETE "http://127.0.0.1:18082/v1/chat/sessions/$SID" "${H[@]}" >/dev/null
LIST2="$(curl -sf "http://127.0.0.1:18082/v1/chat/sessions" "${H[@]}")"
echo "$LIST2" | grep -q "$SID" && fail "hide failed still listed: $LIST2"
ok "hide"

echo "smoke-chat-history: PASS (live)"
