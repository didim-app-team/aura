# Sourced by smoke-memory-lifecycle.sh and smoke-memory-archive-restore.sh.
# Databases named aura_verify_* on the lab aura-pg cluster with the product DDL, reached through the real
# Pooler. The product database is only read for its connection settings.
# Caller sets: ROOT · PORT (local) · DBS (array). After throwaway_up: DBUSER · PASS. `cleanup` runs on exit;
# add own steps in `cleanup_extra`.

NS="${AURA_NS:-aura}"
POD="aura-verify-psql-$$"
PF=""

fail() { echo "FAIL: $*" >&2; exit 1; }
admin() { kubectl -n "$NS" exec "$PRIMARY" -c postgres -- psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }
cleanup_extra() { :; }
cleanup() {
  cleanup_extra
  [[ -z "$PF" ]] || kill "$PF" 2>/dev/null || true
  kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  local db
  for db in "${DBS[@]}"; do
    admin -d postgres -c "DROP DATABASE IF EXISTS ${db} WITH (FORCE)" || echo "WARN: drop database ${db} by hand" >&2
  done
}
wait_port() {
  local i
  for i in $(seq 1 60); do (exec 3<>"/dev/tcp/localhost/$1") 2>/dev/null && return; sleep 0.5; done
  fail "port $1 did not open"
}

throwaway_up() {
  local c s f db files
  for c in kubectl cargo python3; do command -v "$c" >/dev/null 2>&1 || fail "need $c"; done
  for db in "${DBS[@]}"; do [[ "$db" == aura_verify_* ]] || fail "refusing database $db"; done
  # DDL lists and order = what apply-control-ddl.sh, then apply-memory-ddl.sh really apply.
  mapfile -t files < <(for s in control memory; do
    sed -n '/^ENSURE_FILES=(/,/^)/p' "$ROOT/deploy/scripts/apply-$s-ddl.sh"
  done | grep '\.sql' | tr -d ' ')
  [[ "${#files[@]}" -gt 5 ]] || fail "cannot read ENSURE_FILES"

  PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
  local host
  host="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
  DBUSER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
  PRIMARY="$(kubectl -n "$NS" get cluster aura-pg -o jsonpath='{.status.currentPrimary}')"
  [[ -n "$PASS" && -n "$host" && -n "$DBUSER" && -n "$PRIMARY" ]] || fail "missing Pooler DSN env or primary"
  trap cleanup EXIT

  kubectl -n "$NS" run "$POD" --restart=Never --image="${AURA_PSQL_IMAGE:-postgres:16-alpine}" \
    --env="PGPASSWORD=${PASS}" --command -- sleep 300 >/dev/null
  kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
  for db in "${DBS[@]}"; do
    echo "== throwaway database ${db} =="
    admin -d postgres -c "CREATE DATABASE ${db} OWNER ${DBUSER}"
    admin -d "$db" -c "CREATE EXTENSION IF NOT EXISTS vector"
    # Twice: the ensure must be repeatable.
    for _ in 1 2; do
      for f in "${files[@]}"; do
        kubectl -n "$NS" exec -i "$POD" -- env PGOPTIONS= PGCLIENTENCODING=UTF8 \
          psql -h "$host" -U "$DBUSER" -d "$db" -v ON_ERROR_STOP=1 -q < "$ROOT/deploy/sql/$f" 2>&1 \
          | { grep -v NOTICE || true; }
      done
    done
  done
  echo "OK: DDL applied twice through the Pooler"

  kubectl -n "$NS" port-forward svc/aura-pg-pooler "${PORT}:5432" >/dev/null 2>&1 &
  PF=$!
  wait_port "$PORT"
  export AURA_DATABASE_HOST=aura-pg-pooler.localhost AURA_DATABASE_PORT="$PORT" \
    AURA_DATABASE_NAME="${DBS[0]}" AURA_DATABASE_USER="$DBUSER" AURA_DATABASE_PASSWORD="$PASS"
}
