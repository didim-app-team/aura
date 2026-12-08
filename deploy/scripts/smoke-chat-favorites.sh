#!/usr/bin/env bash
# Favorites unit gates + optional live list/star/unstar against control-admin.
# Usage:
#   bash deploy/scripts/smoke-chat-favorites.sh
#   AURA_CHAT_FAVORITES_SMOKE_LIVE=1 bash deploy/scripts/smoke-chat-favorites.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-favorites.sh"

if [[ "${AURA_CHAT_FAVORITES_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-chat-favorites (unit only; set AURA_CHAT_FAVORITES_SMOKE_LIVE=1 for cluster)"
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
POD="aura-fav-ddl-$$"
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
# :local tag may not change → force new pods to pick rebuilt image
kubectl -n "$NS" rollout restart deploy/aura-control-admin
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s
ok "control-admin"

# RFC4122 variant (admin-http UUID_RE requires [89ab] nibble)
TENANT="11111111-1111-4111-8111-111111111111"
PRINCIPAL="fav-smoke-user"
SNAME="fav-smoke-agent"
SVER="1.0.0"

kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   INSERT INTO tenant_meta (id, display_name)
   VALUES ('$TENANT'::uuid, 'fav-smoke')
   ON CONFLICT (id) DO NOTHING;
   SELECT set_config('app.tenant_id', '$TENANT', true);
   INSERT INTO source_meta (
     tenant_id, kind, name, version, entrypoint, bundle_uri, checksum, config, runtime, status, ephemeral
   ) VALUES (
     '$TENANT'::uuid, 'agent', '$SNAME', '$SVER', 'main:factory',
     's3://aura-content/tenants/$TENANT/bundles/agent/$SNAME/$SVER',
     'sha256:favsmoke', '{}'::jsonb, 'nodejs', 'active', true
   )
   ON CONFLICT (tenant_id, kind, name, version) DO UPDATE
     SET status = 'active', ephemeral = true;
   COMMIT;"

SID="$(kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -At -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   SELECT set_config('app.tenant_id', '$TENANT', true);
   SELECT id::text FROM source_meta
    WHERE tenant_id='$TENANT'::uuid AND kind='agent' AND name='$SNAME' AND version='$SVER'
    LIMIT 1;
   COMMIT;" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | tail -1)"
[[ -n "$SID" ]] || fail "seed source id missing"
ok "seed $SID"

TOKEN="${AURA_ADMIN_BEARER:-}"
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(kubectl -n "$NS" get deploy aura-control-admin -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{"="}{.value}{"\n"}{end}' \
    | awk -F= '$1=="AURA_ADMIN_BEARER"{print $2; exit}')"
fi
TOKEN="${TOKEN:-ops-dev-token}"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-control-admin 18083:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18083/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "control-admin healthz timeout"
done

H=(-H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: $PRINCIPAL")
LIST="$(curl -sf "http://127.0.0.1:18083/v1/favorites" "${H[@]}")"
echo "$LIST" | grep -q "$SID" && fail "unexpected pre-star: $LIST" || true
ok "list empty-ish"

STAR="$(curl -sf -X PUT "http://127.0.0.1:18083/v1/favorites/$SID" "${H[@]}")"
echo "$STAR" | grep -q '"favorite":true\|"favorite": true' || fail "star: $STAR"
LIST2="$(curl -sf "http://127.0.0.1:18083/v1/favorites" "${H[@]}")"
echo "$LIST2" | grep -q "$SID" || fail "list missing after star: $LIST2"
ok "star+list"

curl -sf -X DELETE "http://127.0.0.1:18083/v1/favorites/$SID" "${H[@]}" >/dev/null
LIST3="$(curl -sf "http://127.0.0.1:18083/v1/favorites" "${H[@]}")"
echo "$LIST3" | grep -q "$SID" && fail "still listed after unstar: $LIST3"
ok "unstar"

echo "smoke-chat-favorites: PASS (live)"
