#!/usr/bin/env bash
# Ensure svc-memory + agent_checkpoints DDL via Pooler (non-destructive · rows preserved).
# Called by apply-product.sh. Safe to re-run; also refreshes the monthly partition window and
# installs the daily CronJob (deploy/k8s/memory-partitions) that keeps refreshing it.
# compliance_erase.sql reads control_* tables: run apply-control-ddl.sh first.
# Prerequisites: aura ns · aura-pg-pooler · aura-pg-dsn · aura-pg-app · pgvector extension
#   (CNPG postInitApplicationSQL on new clusters; superuser once on older ones).
# Lab wipe instead: init-memory.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
POD="aura-memory-ddl-$$"
SQL_DIR="$ROOT/deploy/sql"
# Order matters: memory_type enum + parents first, partitions after their parents.
ENSURE_FILES=(
  memory_items.sql
  memory_audit.sql
  memory_nodes_edges.sql
  memory_embeddings.sql
  memory_topic_summaries.sql
  memory_chat_sessions.sql
  memory_chat_messages.sql
  memory_partitions_ensure.sql
  agent_checkpoints.sql
  agent_checkpoint_retention.sql
  memory_content_objects.sql
  memory_archive_files.sql
  job_runs.sql
  compliance_erase.sql
)

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

for f in "${ENSURE_FILES[@]}"; do
  [[ -f "$SQL_DIR/$f" ]] || fail "missing $SQL_DIR/$f"
  if grep -Eqi 'DROP[[:space:]]+(TABLE|TYPE)' "$SQL_DIR/$f"; then
    fail "$f must not DROP TABLE/TYPE on apply path — use init-memory.sh"
  fi
done

if [[ "${APPLY_MEMORY_DDL_STATIC:-}" == "1" ]]; then
  echo "apply-memory-ddl: PASS (static only)"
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

echo "== ensure memory DDL (preserve rows) =="
kubectl -n "$NS" run "$POD" --restart=Never --image="${AURA_PSQL_IMAGE:-postgres:16-alpine}" \
  --env="PGPASSWORD=${PASS}" --command -- sleep 300 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
for f in "${ENSURE_FILES[@]}"; do
  kubectl -n "$NS" cp "$SQL_DIR/$f" "$POD:/tmp/$f"
  # Pooler drops startup options (PGOPTIONS), so filter "already exists, skipping" NOTICEs here.
  if ! out="$(kubectl -n "$NS" exec "$POD" -- \
    psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -q -f "/tmp/$f" 2>&1 >/dev/null)"; then
    printf '%s\n' "$out" >&2
    fail "$f apply failed"
  fi
  printf '%s\n' "$out" | grep -v 'NOTICE:' | grep -v '^$' || true
  ok "$f"
done

# Daily partition-window CronJob. Kustomize cannot load ../../sql, so the ConfigMap is built
# here from the same SQL file the apply just used (single source of truth).
echo "== memory partitions CronJob (daily ensure) =="
kubectl -n "$NS" create configmap aura-memory-partitions-sql \
  --from-file=memory_partitions_ensure.sql="$SQL_DIR/memory_partitions_ensure.sql" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl apply -k "$ROOT/deploy/k8s/memory-partitions" >/dev/null
ok "aura-memory-partitions-sql + aura-memory-partitions-cron"

echo "apply-memory-ddl: PASS (rows preserved)"
