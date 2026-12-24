#!/usr/bin/env bash
# The capture program end to end on this machine: real nats-server (JetStream), real PostgreSQL with the
# product DDL, real PgBouncer (transaction mode), a fake LLM Gateway. Failures are retried, end in AURA_DLQ,
# and nothing is saved twice. No cluster is used.
# Needs in PATH: cargo, python3, initdb, pg_ctl, psql (pgvector available), pgbouncer, nats-server
# (or NATS_SERVER_BIN). Where to get them: deploy/docs/agent-checkpoints.md «검증».
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export NATS_SERVER_BIN="${NATS_SERVER_BIN:-nats-server}"
fail() { echo "FAIL: $*" >&2; exit 1; }
for c in cargo python3 initdb pg_ctl psql pgbouncer "$NATS_SERVER_BIN"; do
  command -v "$c" >/dev/null || fail "missing $c"
done
TMP="$(mktemp -d)"
cleanup() {
  [[ ! -f "$TMP/pgb.pid" ]] || kill "$(cat "$TMP/pgb.pid")" 2>/dev/null || true
  pg_ctl -D "$TMP/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT
unset PGHOST PGUSER PGPASSWORD PGDATABASE PGPORT
port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }

echo "== PostgreSQL, PgBouncer, product DDL =="
DB="aura_verify_$$"
PGPORT="$(port)"; BPORT="$(port)"
export PGPORT
initdb -D "$TMP/pg" -U postgres -A trust >/dev/null
pg_ctl -D "$TMP/pg" -l "$TMP/pg.log" -w -o "-k $TMP -c listen_addresses=127.0.0.1" start >/dev/null
psql -Xq -h "$TMP" -U postgres -v ON_ERROR_STOP=1 -c "CREATE ROLE aura LOGIN PASSWORD 'x'" -c "CREATE DATABASE $DB OWNER aura"
psql -Xq -h "$TMP" -U postgres -d "$DB" -v ON_ERROR_STOP=1 -c "CREATE EXTENSION vector"
printf '"aura" "x"\n' >"$TMP/users"
cat >"$TMP/pgb.ini" <<INI
[databases]
* = host=127.0.0.1 port=$PGPORT
[pgbouncer]
listen_addr = 127.0.0.1
listen_port = $BPORT
unix_socket_dir =
auth_type = plain
auth_file = $TMP/users
pool_mode = transaction
max_prepared_statements = 100
ignore_startup_parameters = extra_float_digits
logfile = $TMP/pgb.log
pidfile = $TMP/pgb.pid
INI
pgbouncer -q -d "$TMP/pgb.ini"
mapfile -t DDL < <(for s in control memory; do
  sed -n '/^ENSURE_FILES=(/,/^)/p' "$ROOT/deploy/scripts/apply-$s-ddl.sh"
done | grep '\.sql' | tr -d ' ')
[[ ${#DDL[@]} -gt 5 ]] || fail "cannot read ENSURE_FILES"
for f in "${DDL[@]}"; do
  psql -Xq -h "$TMP" -U aura -d "$DB" -v ON_ERROR_STOP=1 -f "$ROOT/deploy/sql/$f" >/dev/null 2>"$TMP/err" || fail "$f: $(cat "$TMP/err")"
done

echo "== live tests =="
cd "$ROOT"
AURA_DATABASE_HOST=aura-pg-pooler.localhost AURA_DATABASE_PORT="$BPORT" AURA_DATABASE_NAME="$DB" \
  AURA_DATABASE_USER=aura AURA_DATABASE_PASSWORD=x \
  cargo test --no-fail-fast -p aura-memory --test capture_live -- --ignored "$@"
echo "smoke-memory-capture-retry: PASS"
