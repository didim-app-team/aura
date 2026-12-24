#!/usr/bin/env bash
# Admin API access checks on a throwaway local PostgreSQL (no cluster). Needs initdb, pg_ctl, psql in PATH
# and `npm install` in services/control.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${SMOKE_PG_PORT:-55471}"
for c in initdb pg_ctl psql node; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done
TMP="$(mktemp -d)"
cleanup() {
  pg_ctl -D "$TMP/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

initdb -D "$TMP/pg" -U postgres -A trust >/dev/null
pg_ctl -D "$TMP/pg" -l "$TMP/pg.log" -w start \
  -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null || { cat "$TMP/pg.log" >&2; exit 1; }
sql() { psql -qX -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PORT" "$@"; }
sql -U postgres -c "CREATE ROLE aura LOGIN" -c "CREATE DATABASE aura OWNER aura"
ddl=()
for f in control_meta control_acl control_user_secrets control_tool_policies control_bundle_scans; do ddl+=(-f "$ROOT/deploy/sql/$f.sql"); done
sql -U aura -d aura "${ddl[@]}" >/dev/null 2>"$TMP/ddl.log" || { cat "$TMP/ddl.log" >&2; exit 1; }

AURA_TEST_PG_URL="postgres://aura@127.0.0.1:$PORT/aura" timeout 60 node "$ROOT/services/control/source-access.selftest.js"
echo "smoke-source-access: PASS"
