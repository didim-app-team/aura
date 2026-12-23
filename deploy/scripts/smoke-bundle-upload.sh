#!/usr/bin/env bash
# Bundle registration on a throwaway local PostgreSQL and RustFS (no cluster): the file of a registered
# version never changes. Needs initdb, pg_ctl, psql, rustfs in PATH and `npm install` in services/control.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PG_PORT="${SMOKE_PG_PORT:-55469}"
S3_PORT="${SMOKE_S3_PORT:-59001}"
for c in initdb pg_ctl psql rustfs node; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done
TMP="$(mktemp -d)"
S3_PID=""
cleanup() {
  if [[ -n "$S3_PID" ]]; then kill "$S3_PID" 2>/dev/null || true; wait "$S3_PID" 2>/dev/null || true; fi
  pg_ctl -D "$TMP/pg" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

initdb -D "$TMP/pg" -U postgres -A trust >/dev/null
pg_ctl -D "$TMP/pg" -l "$TMP/pg.log" -w start \
  -o "-p $PG_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" >/dev/null || { cat "$TMP/pg.log" >&2; exit 1; }
sql() { psql -qX -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PORT" "$@"; }
sql -U postgres -c "CREATE ROLE aura LOGIN" -c "CREATE DATABASE aura OWNER aura"
ddl=()
for f in control_meta control_tool_policies control_bundle_scans; do ddl+=(-f "$ROOT/deploy/sql/$f.sql"); done
sql -U aura -d aura "${ddl[@]}" >/dev/null 2>"$TMP/ddl.log" || { cat "$TMP/ddl.log" >&2; exit 1; }

export ACCESS_KEY_ID=key-smoke ACCESS_SECRET_KEY=secret-of-smoke-0123456789
mkdir "$TMP/s3"
RUSTFS_ADDRESS="127.0.0.1:$S3_PORT" RUSTFS_CONSOLE_ENABLE=false RUSTFS_REGION=us-east-1 RUSTFS_OBS_LOG_DIRECTORY="$TMP/s3log" \
  RUSTFS_ACCESS_KEY="$ACCESS_KEY_ID" RUSTFS_SECRET_KEY="$ACCESS_SECRET_KEY" rustfs "$TMP/s3" >"$TMP/s3.log" 2>&1 &
S3_PID=$!
make_bucket() {
  curl -fsS -o /dev/null -X PUT --aws-sigv4 "aws:amz:us-east-1:s3" --user "$ACCESS_KEY_ID:$ACCESS_SECRET_KEY" \
    "http://127.0.0.1:$S3_PORT/aura-content" 2>/dev/null
}
for i in $(seq 100); do
  make_bucket && break
  [[ "$i" != 100 ]] || { echo "FAIL: rustfs did not start" >&2; cat "$TMP/s3.log" >&2; exit 1; }
  sleep 0.2
done

AURA_TEST_PG_URL="postgres://aura@127.0.0.1:$PG_PORT/aura" \
  AURA_S3_ENDPOINT="http://127.0.0.1:$S3_PORT" AURA_S3_REGION=us-east-1 \
  timeout 60 node "$ROOT/services/control/bundle-upload.selftest.js"
echo "smoke-bundle-upload: PASS"
