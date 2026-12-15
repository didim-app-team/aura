#!/usr/bin/env bash
# Lab/dev: DROP svc-memory tables (memory_reset.sql) then non-destructive ensure (apply-memory-ddl.sh).
# Destructive — not called by apply-product. agent_checkpoints is kept.
# Usage: bash deploy/scripts/init-memory.sh --yes
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RESET_SQL="$ROOT/deploy/sql/memory_reset.sql"
NS="${AURA_NS:-aura}"
POD="aura-memory-init-$$"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

[[ "${1:-}" == "--yes" ]] || fail "destructive lab wipe of all memory_* rows — re-run with --yes"
need kubectl
need python3
[[ -f "$RESET_SQL" ]] || fail "missing $RESET_SQL"

PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
[[ -n "$PASS" && -n "$HOST" && -n "$DB" && -n "$USER" ]] || fail "missing Pooler DSN env (aura-pg-app / aura-pg-dsn)"

cleanup() {
  kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== wipe memory tables (DROP CASCADE) =="
kubectl -n "$NS" run "$POD" --restart=Never --image="${AURA_PSQL_IMAGE:-postgres:16-alpine}" \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$RESET_SQL" "$POD:/tmp/memory_reset.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -q -f /tmp/memory_reset.sql
ok "memory tables dropped"

echo "== ensure memory DDL =="
bash "$ROOT/deploy/scripts/apply-memory-ddl.sh"

echo
echo "init-memory: PASS (lab wipe + ensure)"
