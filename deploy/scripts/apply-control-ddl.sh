#!/usr/bin/env bash
# Ensure svc-control DDL via Pooler (non-destructive · rows preserved).
# Called by apply-admin-ui.sh and apply-ghcr-pin.sh, always BEFORE a new control-admin image:
# the image may write tables that only this script creates (e.g. control_attachments).
# Lab wipe instead: init-control-meta.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
POD="aura-control-ddl-$$"
SQL_DIR="$ROOT/deploy/sql"
ENSURE_FILES=(
  control_meta.sql
  control_acl.sql
  control_chat_feedback.sql
  control_user_secrets.sql
  control_attachments.sql
  control_local_auth.sql
  control_tool_policies.sql
  control_bundle_scans.sql
)

fail() { echo "FAIL: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

for f in "${ENSURE_FILES[@]}"; do
  [[ -f "$SQL_DIR/$f" ]] || fail "missing $SQL_DIR/$f"
  if grep -Eqi 'DROP[[:space:]]+TABLE' "$SQL_DIR/$f"; then
    fail "$f must not DROP TABLE on apply path — use init-control-meta.sh"
  fi
done
if [[ "${APPLY_CONTROL_DDL_STATIC:-}" == "1" ]]; then
  echo "apply-control-ddl: PASS (static only)"
  exit 0
fi

need kubectl
need python3
PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
[[ -n "$PASS" && -n "$HOST" && -n "$DB" && -n "$USER" ]] || fail "missing Pooler DSN env (aura-pg-app / aura-pg-dsn)"

cleanup() {
  kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "== ensure control DDL (preserve rows) =="
kubectl -n "$NS" run "$POD" --restart=Never --image="${AURA_PSQL_IMAGE:-postgres:16-alpine}" \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
for f in "${ENSURE_FILES[@]}"; do
  kubectl -n "$NS" cp "$SQL_DIR/$f" "$POD:/tmp/$f"
  if ! out="$(kubectl -n "$NS" exec "$POD" -- \
    psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -q -f "/tmp/$f" 2>&1 >/dev/null)"; then
    printf '%s\n' "$out" >&2
    fail "$f apply failed"
  fi
  echo "OK: $f"
done
echo "apply-control-ddl: PASS (rows preserved)"
