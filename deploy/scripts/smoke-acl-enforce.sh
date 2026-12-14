#!/usr/bin/env bash
# ACL enforce unit gates + optional live resolve deny/allow against control-resolve.
# Usage:
#   bash deploy/scripts/smoke-acl-enforce.sh
#   AURA_ACL_SMOKE_LIVE=1 bash deploy/scripts/smoke-acl-enforce.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-identity-acl.sh"

if [[ "${AURA_ACL_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-acl-enforce (unit only; set AURA_ACL_SMOKE_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need python3

# Ensure DDL
PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
POD="aura-acl-ddl-$$"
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

# Prefer local image when present (lab)
if docker image inspect aura/control-resolve:local >/dev/null 2>&1; then
  kubectl -n "$NS" set image deploy/aura-control-resolve resolve=aura/control-resolve:local
fi
kubectl -n "$NS" set env deploy/aura-control-resolve AURA_ACL_ENFORCE=1
kubectl -n "$NS" rollout status deploy/aura-control-resolve --timeout=120s

TENANT="11111111-1111-1111-1111-111111111111"
SNAME="acl-smoke-agent"
SVER="1.0.0"

# Seed tenant + private agent fixture (idempotent)
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   INSERT INTO tenant_meta (id, display_name)
   VALUES ('$TENANT'::uuid, 'acl-smoke')
   ON CONFLICT (id) DO NOTHING;
   SELECT set_config('app.tenant_id', '$TENANT', true);
   INSERT INTO source_meta (
     tenant_id, kind, name, version, entrypoint, bundle_uri, checksum, config, runtime, status, ephemeral
   ) VALUES (
     '$TENANT'::uuid, 'agent', '$SNAME', '$SVER', 'main:factory',
     's3://aura-content/tenants/$TENANT/bundles/agent/$SNAME/$SVER',
     'sha256:aclsmoke', '{}'::jsonb, 'nodejs', 'active', true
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

kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   SELECT set_config('app.tenant_id', '$TENANT', true);
   DELETE FROM control_source_acl WHERE source_meta_id = '$SID'::uuid AND resource_kind = 'agent';
   INSERT INTO control_source_acl (tenant_id, source_meta_id, resource_kind, visibility, owner_principal)
   VALUES ('$TENANT'::uuid, '$SID'::uuid, 'agent', 'private', 'owner-acl');
   COMMIT;"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-control-resolve 18081:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup2() { kill "$PF_PID" 2>/dev/null || true; cleanup; }
trap cleanup2 EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18081/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "resolve healthz timeout"
done

DENY_CODE="$(curl -s -o /tmp/acl-deny.json -w '%{http_code}' -X POST http://127.0.0.1:18081/rpc \
  -H 'Content-Type: application/json' \
  -d "{\"tenant_id\":\"$TENANT\",\"kind\":\"agent\",\"name\":\"$SNAME\",\"version\":\"$SVER\",\"principal\":{\"id\":\"stranger\",\"tenant_id\":\"$TENANT\"}}")"
DENY="$(cat /tmp/acl-deny.json)"
echo "$DENY" | grep -q 'acl_denied' || fail "expected acl_denied (http $DENY_CODE) got $DENY"
ok "stranger denied"

ALLOW_CODE="$(curl -s -o /tmp/acl-allow.json -w '%{http_code}' -X POST http://127.0.0.1:18081/rpc \
  -H 'Content-Type: application/json' \
  -d "{\"tenant_id\":\"$TENANT\",\"kind\":\"agent\",\"name\":\"$SNAME\",\"version\":\"$SVER\",\"principal\":{\"id\":\"owner-acl\",\"tenant_id\":\"$TENANT\"}}")"
ALLOW="$(cat /tmp/acl-allow.json)"
[[ "$ALLOW_CODE" == "200" ]] || fail "allow http $ALLOW_CODE body $ALLOW"
echo "$ALLOW" | grep -q 'control.resolve.done' || fail "expected done got $ALLOW"
ok "owner allowed"

# Platform catalog: global agent visible via other-tenant resolve fallback
PLATFORM="00000000-0000-4000-a000-000000000001"
PNAME="acl-plat-agent"
PVER="1.0.0"
kubectl -n "$NS" set env deploy/aura-control-resolve \
  AURA_PLATFORM_TENANT_ID="$PLATFORM" AURA_ACL_ENFORCE=1
kubectl -n "$NS" rollout status deploy/aura-control-resolve --timeout=120s
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   INSERT INTO tenant_meta (id, display_name)
   VALUES ('$PLATFORM'::uuid, 'platform')
   ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name;
   SELECT set_config('app.tenant_id', '$PLATFORM', true);
   INSERT INTO source_meta (
     tenant_id, kind, name, version, entrypoint, bundle_uri, checksum, config, runtime, status, ephemeral
   ) VALUES (
     '$PLATFORM'::uuid, 'agent', '$PNAME', '$PVER', 'main:factory',
     's3://aura-content/tenants/$PLATFORM/bundles/agent/$PNAME/$PVER',
     'sha256:aclplat', '{\"visibility\":\"global\"}'::jsonb, 'nodejs', 'active', false
   )
   ON CONFLICT (tenant_id, kind, name, version) DO UPDATE
     SET status = 'active', ephemeral = false, config = EXCLUDED.config;
   COMMIT;"
PSID="$(kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -At -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   SELECT set_config('app.tenant_id', '$PLATFORM', true);
   SELECT id::text FROM source_meta
    WHERE tenant_id='$PLATFORM'::uuid AND kind='agent' AND name='$PNAME' AND version='$PVER'
    LIMIT 1;
   COMMIT;" | grep -Eo '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | tail -1)"
[[ -n "$PSID" ]] || fail "platform source id missing"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -c \
  "BEGIN;
   SELECT set_config('app.tenant_id', '$PLATFORM', true);
   DELETE FROM control_source_acl WHERE source_meta_id = '$PSID'::uuid AND resource_kind = 'agent';
   INSERT INTO control_source_acl (tenant_id, source_meta_id, resource_kind, visibility)
   VALUES ('$PLATFORM'::uuid, '$PSID'::uuid, 'agent', 'global');
   COMMIT;"

PLAT_CODE="$(curl -s -o /tmp/acl-plat.json -w '%{http_code}' -X POST http://127.0.0.1:18081/rpc \
  -H 'Content-Type: application/json' \
  -d "{\"tenant_id\":\"$TENANT\",\"kind\":\"agent\",\"name\":\"$PNAME\",\"version\":\"$PVER\",\"principal\":{\"id\":\"other-tenant-user\",\"tenant_id\":\"$TENANT\"}}")"
PLAT="$(cat /tmp/acl-plat.json)"
[[ "$PLAT_CODE" == "200" ]] || fail "platform fallback http $PLAT_CODE body $PLAT"
echo "$PLAT" | grep -q 'control.resolve.done' || fail "expected platform resolve.done got $PLAT"
ok "platform global resolve fallback"

echo "smoke-acl-enforce: PASS (live)"
