#!/usr/bin/env bash
# Local AuthN smoke: unit gates + optional live upsert/login against aura-auth.
# Usage:
#   bash deploy/scripts/smoke-local-auth.sh           # cargo + check
#   AURA_AUTH_SMOKE_LIVE=1 bash deploy/scripts/smoke-local-auth.sh  # + cluster
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-authn-edge.sh"

if [[ "${AURA_AUTH_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-local-auth (unit only; set AURA_AUTH_SMOKE_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need python3

kubectl -n "$NS" get deploy aura-auth >/dev/null 2>&1 || fail "aura-auth deploy missing — apply deploy/k8s/auth"
kubectl -n "$NS" rollout status deploy/aura-auth --timeout=120s

# Apply DDL (idempotent)
PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
POD="aura-local-auth-ddl-$$"
cleanup() { kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT
kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- sleep 120 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$ROOT/deploy/sql/control_local_auth.sql" "$POD:/tmp/control_local_auth.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_local_auth.sql
ok "DDL applied"

# Port-forward + upsert/login
PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-auth 18080:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18080/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "port-forward healthz timeout: $(cat "$PF_LOG")"
done

TENANT="11111111-1111-1111-1111-111111111111"
ADMIN="${AURA_ADMIN_BEARER:-ops-dev-token}"
UPSERT="$(curl -sf -X PUT http://127.0.0.1:18080/auth/users \
  -H "Authorization: Bearer ${ADMIN}" \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"smoke\",\"principal_id\":\"user-smoke\",\"password\":\"SmokePass1!\"}")" \
  || fail "upsert failed"
echo "$UPSERT" | grep -q '"username":"smoke"' || fail "upsert body: $UPSERT"
echo "$UPSERT" | grep -qi password && fail "upsert leaked password"
ok "upsert"

LOGIN="$(curl -sf -X POST http://127.0.0.1:18080/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"smoke\",\"password\":\"SmokePass1!\"}")" \
  || fail "login failed"
TOKEN="$(echo "$LOGIN" | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')"
[[ -n "$TOKEN" ]] || fail "empty token"
ok "login"

# tenant_meta display_name resolve
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "INSERT INTO tenant_meta (id, display_name) VALUES ('${TENANT}'::uuid, 'Smoke Tenant')
   ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, updated_at = now();" \
  >/dev/null
NAME_LOGIN="$(curl -sf -X POST http://127.0.0.1:18080/auth/login \
  -H "Content-Type: application/json" \
  -d '{"tenant_id":"Smoke Tenant","username":"smoke","password":"SmokePass1!"}')" \
  || fail "login by tenant name failed"
NAME_TID="$(echo "$NAME_LOGIN" | python3 -c 'import sys,json; print(json.load(sys.stdin)["tenant_id"])')"
[[ "$NAME_TID" == "$TENANT" ]] || fail "name login tenant_id want $TENANT got $NAME_TID"
BAD_NAME="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18080/auth/login \
  -H "Content-Type: application/json" \
  -d '{"tenant_id":"not-a-uuid","username":"smoke","password":"SmokePass1!"}')"
[[ "$BAD_NAME" == "401" ]] || fail "bad tenant name expected 401 got $BAD_NAME"
ok "login by tenant display_name"

BAD="$(curl -s -o /dev/null -w '%{http_code}' -X POST http://127.0.0.1:18080/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"smoke\",\"password\":\"wrong\"}")"
[[ "$BAD" == "401" ]] || fail "expected 401 got $BAD"
ok "bad password → 401"

CHG="$(curl -sf -X POST http://127.0.0.1:18080/auth/password \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"current_password":"SmokePass1!","new_password":"SmokePass2!"}')" \
  || fail "change password failed"
echo "$CHG" | grep -q '"ok":true' || fail "change body: $CHG"
echo "$CHG" | grep -qi password && fail "change leaked password"
ok "change password"

LOGIN2="$(curl -sf -X POST http://127.0.0.1:18080/auth/login \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"smoke\",\"password\":\"SmokePass2!\"}")" \
  || fail "login after change failed"
ok "login with new password"

RESET="$(curl -sf -X PUT http://127.0.0.1:18080/auth/users \
  -H "Authorization: Bearer ${ADMIN}" \
  -H "Content-Type: application/json" \
  -d "{\"tenant_id\":\"${TENANT}\",\"username\":\"smoke\",\"principal_id\":\"user-smoke\",\"password\":\"SmokePass1!\"}")" \
  || fail "admin reset failed"
echo "$RESET" | grep -qi password && fail "reset leaked password"
ok "admin password reset"

echo "smoke-local-auth: PASS (live)"
