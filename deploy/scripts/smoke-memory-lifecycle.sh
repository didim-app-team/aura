#!/usr/bin/env bash
# Lab smoke: TTL drop · archive · object GC · content_ref guard · compliance.erase, through the real Pooler, on throwaway data.
# Creates its own database (aura_verify_<pid>) on the aura-pg cluster and drops it on exit.
# Never touches the product database, the aura-content bucket or NATS (fakes in these tests).
# Usage: bash deploy/scripts/smoke-memory-lifecycle.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
PORT="${SMOKE_PG_PORT:-15433}"
DB="aura_verify_$$"
POD="aura-lifecycle-smoke-$$"

fail() { echo "FAIL: $*" >&2; exit 1; }
for c in kubectl cargo python3; do command -v "$c" >/dev/null 2>&1 || fail "need $c"; done

# DDL lists and order = what apply-control-ddl.sh, then apply-memory-ddl.sh really apply.
mapfile -t FILES < <(for s in control memory; do
  sed -n '/^ENSURE_FILES=(/,/^)/p' "$ROOT/deploy/scripts/apply-$s-ddl.sh"
done | grep '\.sql' | tr -d ' ')
[[ "${#FILES[@]}" -gt 5 ]] || fail "cannot read ENSURE_FILES"

PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DBUSER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
PRIMARY="$(kubectl -n "$NS" get cluster aura-pg -o jsonpath='{.status.currentPrimary}')"
[[ -n "$PASS" && -n "$HOST" && -n "$DBUSER" && -n "$PRIMARY" ]] || fail "missing Pooler DSN env or primary"
admin() { kubectl -n "$NS" exec "$PRIMARY" -c postgres -- psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

PF=""
cleanup() {
  [[ -z "$PF" ]] || kill "$PF" 2>/dev/null || true
  kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  admin -d postgres -c "DROP DATABASE IF EXISTS ${DB} WITH (FORCE)" || echo "WARN: drop database ${DB} by hand" >&2
}
trap cleanup EXIT

echo "== throwaway database ${DB} =="
admin -d postgres -c "CREATE DATABASE ${DB} OWNER ${DBUSER}"
admin -d "$DB" -c "CREATE EXTENSION IF NOT EXISTS vector"
kubectl -n "$NS" run "$POD" --restart=Never --image="${AURA_PSQL_IMAGE:-postgres:16-alpine}" \
  --env="PGPASSWORD=${PASS}" --command -- sleep 300 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
# Twice: the ensure must be repeatable.
for _ in 1 2; do
  for f in "${FILES[@]}"; do
    kubectl -n "$NS" exec -i "$POD" -- env PGOPTIONS= PGCLIENTENCODING=UTF8 \
      psql -h "$HOST" -U "$DBUSER" -d "$DB" -v ON_ERROR_STOP=1 -q < "$ROOT/deploy/sql/$f" 2>&1 \
      | { grep -v NOTICE || true; }
  done
done
echo "OK: DDL applied twice through the Pooler"

kubectl -n "$NS" port-forward svc/aura-pg-pooler "${PORT}:5432" >/dev/null 2>&1 &
PF=$!
for _ in $(seq 1 20); do (exec 3<>"/dev/tcp/localhost/${PORT}") 2>/dev/null && break; sleep 0.5; done
echo "== live tests =="
(cd "$ROOT" && AURA_DATABASE_HOST=aura-pg-pooler.localhost AURA_DATABASE_PORT="$PORT" \
  AURA_DATABASE_NAME="$DB" AURA_DATABASE_USER="$DBUSER" AURA_DATABASE_PASSWORD="$PASS" \
  cargo test --no-fail-fast -p aura-memory -p aura-compliance-erase --test lifecycle_live --test archive_live --test erase_live -- --ignored --test-threads=1)
echo "smoke-memory-lifecycle: PASS"
