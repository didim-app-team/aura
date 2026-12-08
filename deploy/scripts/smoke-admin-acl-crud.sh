#!/usr/bin/env bash
# Admin ACL CRUD unit gates + optional live principals/groups/acl against control-admin.
# Usage:
#   bash deploy/scripts/smoke-admin-acl-crud.sh
#   AURA_ADMIN_ACL_SMOKE_LIVE=1 bash deploy/scripts/smoke-admin-acl-crud.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-admin-acl-crud.sh"

if [[ "${AURA_ADMIN_ACL_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-admin-acl-crud (unit only; set AURA_ADMIN_ACL_SMOKE_LIVE=1 for cluster)"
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
POD="aura-acl-admin-ddl-$$"
cleanup() { kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT

kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$ROOT/deploy/sql/control_acl.sql" "$POD:/tmp/control_acl.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_acl.sql
ok "ACL DDL"

echo "== build/deploy control-admin:local =="
docker build -f "$ROOT/services/control/Dockerfile" -t aura/control-admin:local "$ROOT"
kubectl -n "$NS" set image deploy/aura-control-admin control-admin=aura/control-admin:local
kubectl -n "$NS" rollout restart deploy/aura-control-admin
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s
ok "control-admin"

TENANT="11111111-1111-4111-8111-111111111111"
PRINCIPAL="acl-admin-smoke"
MCP_SRC="$(kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -At -v ON_ERROR_STOP=1 -c \
  "BEGIN; SELECT set_config('app.tenant_id','$TENANT',true);
   SELECT id::text FROM source_meta
    WHERE tenant_id='$TENANT'::uuid AND kind='mcp' AND status='active'
    ORDER BY created_at LIMIT 1; COMMIT;" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | tail -1)"
[[ -n "$MCP_SRC" ]] || fail "need an active mcp source"

TOKEN="${AURA_ADMIN_BEARER:-}"
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(kubectl -n "$NS" get deploy aura-control-admin -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{"="}{.value}{"\n"}{end}' \
    | awk -F= '$1=="AURA_ADMIN_BEARER"{print $2; exit}')"
fi
TOKEN="${TOKEN:-ops-dev-token}"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-control-admin 18087:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18087/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "control-admin healthz timeout"
done

H=(-H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "content-type: application/json")

UP="$(curl -sf -X POST "http://127.0.0.1:18087/v1/principals" "${H[@]}" \
  -d "{\"principal_id\":\"$PRINCIPAL\",\"display_name\":\"ACL Admin Smoke\"}")"
echo "$UP" | grep -q "$PRINCIPAL" || fail "upsert principal: $UP"
ok "principal"

G="$(curl -sf -X POST "http://127.0.0.1:18087/v1/groups" "${H[@]}" \
  -d '{"name":"acl-smoke-group"}')"
GID="$(echo "$G" | python3 -c 'import sys,json; print(json.load(sys.stdin)["group"]["id"])')"
[[ -n "$GID" ]] || fail "group id missing: $G"
ok "group $GID"

curl -sf -X PUT "http://127.0.0.1:18087/v1/groups/$GID/members/$PRINCIPAL" "${H[@]}" >/dev/null
MEM="$(curl -sf "http://127.0.0.1:18087/v1/groups/$GID/members" "${H[@]}")"
echo "$MEM" | grep -q "$PRINCIPAL" || fail "member missing: $MEM"
ok "member"

ACL="$(curl -sf -X PUT "http://127.0.0.1:18087/v1/sources/$MCP_SRC/acl" "${H[@]}" \
  -d "{\"grants\":[{\"principal_id\":\"$PRINCIPAL\"}]}")"
echo "$ACL" | grep -q "$PRINCIPAL" || fail "mcp grant: $ACL"
ok "mcp grant"

curl -sf -X DELETE "http://127.0.0.1:18087/v1/groups/$GID/members/$PRINCIPAL" "${H[@]}" >/dev/null
curl -sf -X DELETE "http://127.0.0.1:18087/v1/groups/$GID" "${H[@]}" >/dev/null
ok "cleanup group"

echo "smoke-admin-acl-crud: PASS (live)"
