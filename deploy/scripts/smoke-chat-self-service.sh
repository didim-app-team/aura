#!/usr/bin/env bash
# Self-service unit gates + optional live me/visibility against control-admin.
# Usage:
#   bash deploy/scripts/smoke-chat-self-service.sh
#   AURA_CHAT_SELF_SERVICE_SMOKE_LIVE=1 bash deploy/scripts/smoke-chat-self-service.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-self-service.sh"
if [[ -n "${AURA_TEST_PG:-}" ]]; then
  node "$ROOT/services/control/context-postgres.selftest.cjs"
fi

if [[ "${AURA_CHAT_SELF_SERVICE_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-chat-self-service (unit only; set AURA_CHAT_SELF_SERVICE_SMOKE_LIVE=1 for cluster)"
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
POD="aura-ss-ddl-$$"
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
PRINCIPAL="ss-smoke-user"
SRC="cccccccc-cccc-4ccc-8ccc-cccccccccccc"

TOKEN="${AURA_ADMIN_BEARER:-}"
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(kubectl -n "$NS" get deploy aura-control-admin -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{"="}{.value}{"\n"}{end}' \
    | awk -F= '$1=="AURA_ADMIN_BEARER"{print $2; exit}')"
fi
TOKEN="${TOKEN:-ops-dev-token}"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-control-admin 18086:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18086/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "control-admin healthz timeout"
done

H=(-H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL" -H "content-type: application/json")

ME="$(curl -sf "http://127.0.0.1:18086/v1/me" "${H[@]}")"
echo "$ME" | grep -q "$PRINCIPAL" || fail "me: $ME"
ok "me"

PATCH="$(curl -sf -X PATCH "http://127.0.0.1:18086/v1/me" "${H[@]}" \
  -d '{"display_name":"Self Service Smoke"}')"
echo "$PATCH" | grep -q 'Self Service Smoke' || fail "patch me: $PATCH"
ok "patch me"

curl -sf "http://127.0.0.1:18086/v1/me/groups" "${H[@]}" >/dev/null
ok "groups"

# Ensure a private owned agent exists for visibility (upsert via SQL if missing).
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c "
SET app.tenant_id = '${TENANT}';
INSERT INTO source_meta (
  id, tenant_id, kind, name, version, status, entrypoint, runtime,
  bundle_uri, checksum, config, ephemeral
)
VALUES (
  '${SRC}'::uuid, '${TENANT}'::uuid, 'agent', 'ss-smoke', '0.0.1', 'active',
  'aura:createAgent', 'nodejs',
  's3://aura-content/smoke/ss-smoke.zip', 'sha256:ss-smoke',
  '{\"owner_principal_id\":\"${PRINCIPAL}\",\"visibility\":\"private\",\"goal\":\"smoke\"}'::jsonb,
  false
)
ON CONFLICT (id) DO UPDATE SET
  config = EXCLUDED.config, status = 'active', ephemeral = false;
" >/dev/null
ok "seed source"

VIS="$(curl -sf -X PUT "http://127.0.0.1:18086/v1/sources/${SRC}/visibility" "${H[@]}" \
  -d '{"visibility":"public"}')"
echo "$VIS" | grep -q '"visibility":"public"\|"visibility": "public"' || fail "visibility: $VIS"
ok "visibility"

DENY="$(curl -s -o /tmp/ss-deny.json -w '%{http_code}' -X PUT \
  "http://127.0.0.1:18086/v1/sources/${SRC}/visibility" \
  -H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" \
  -H "x-aura-principal-id: other-user" -H "content-type: application/json" \
  -d '{"visibility":"private"}')"
[[ "$DENY" == "403" ]] || fail "expected 403 for non-owner, got $DENY $(cat /tmp/ss-deny.json)"
ok "owner gate"

echo "smoke-chat-self-service: PASS (live)"
