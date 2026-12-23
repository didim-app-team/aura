#!/usr/bin/env bash
# control-admin transactions on a throwaway local PostgreSQL (no cluster). Needs initdb, pg_ctl in PATH
# and `npm install` in services/control.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${SMOKE_PG_PORT:-55468}"
for c in initdb pg_ctl node; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done
TMP="$(mktemp -d)"
trap 'pg_ctl -D "$TMP/pg" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
initdb -D "$TMP/pg" -U postgres -A trust >/dev/null
pg_ctl -D "$TMP/pg" -l "$TMP/log" -w start \
  -o "-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null || { cat "$TMP/log" >&2; exit 1; }
AURA_TEST_PG_URL="postgres://postgres@127.0.0.1:$PORT/postgres" timeout 60 node "$ROOT/services/control/tenant-tx.selftest.js"
echo "smoke-control-tenant-tx: PASS"
