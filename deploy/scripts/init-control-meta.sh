#!/usr/bin/env bash
# Lab/dev: DROP control meta tables then ensure DDL (tenant/source/user/audit).
# Not called by apply-product / apply-admin-ui — those keep existing rows.
# Usage: bash deploy/scripts/init-control-meta.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RESET_SQL="$ROOT/deploy/sql/control_meta_reset.sql"
ENSURE_SQL="$ROOT/deploy/sql/control_meta.sql"
NS="${AURA_NS:-aura}"
POD="aura-control-meta-init-$$"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

need kubectl
need python3
[[ -f "$RESET_SQL" ]] || fail "missing $RESET_SQL"
[[ -f "$ENSURE_SQL" ]] || fail "missing $ENSURE_SQL"

PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
[[ -n "$PASS" && -n "$HOST" && -n "$DB" && -n "$USER" ]] || fail "missing Pooler DSN env (aura-pg-app / aura-pg-dsn)"

cleanup() {
  kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== wipe control meta (DROP CASCADE) =="
kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$RESET_SQL" "$POD:/tmp/control_meta_reset.sql"
kubectl -n "$NS" cp "$ENSURE_SQL" "$POD:/tmp/control_meta.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_meta_reset.sql
ok "tables dropped"

echo "== ensure control_meta DDL =="
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_meta.sql
ok "DDL applied"

echo
echo "init-control-meta: PASS (lab wipe + ensure)"
echo "  re-register scaffolds: bash deploy/scripts/register-scaffold-bundles.sh"
