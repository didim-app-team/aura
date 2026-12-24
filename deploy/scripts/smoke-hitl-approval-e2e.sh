#!/usr/bin/env bash
# Tool approval end to end on this machine (hitl-approval.md §10), no cluster:
# Gateway binary · NATS JetStream · Postgres · agent/mcp handlers (Node and Python) · audit consumer.
# Needs: nats-server (or NATS_SERVER_BIN) · psql + a scratch database in PG* env (control DDL is applied
# to it) · python with nats-py, fastapi, cryptography (or HITL_PYTHON).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
NATS_BIN="${NATS_SERVER_BIN:-nats-server}"
PSQL="${PSQL_BIN:-psql}"
for c in "$NATS_BIN" "$PSQL" cargo node; do command -v "$c" >/dev/null || { echo "FAIL: need $c" >&2; exit 1; }; done
: "${PGDATABASE:?set PG* to a scratch database}"

TMP="$(mktemp -d)"
PIDS=()
trap 'kill "${PIDS[@]}" 2>/dev/null || true; rm -rf "$TMP"' EXIT

cargo build -q -p aura-gateway
for f in control_meta control_tool_policies; do
  "$PSQL" -v ON_ERROR_STOP=1 -q -f "deploy/sql/$f.sql" >/dev/null 2>"$TMP/sql.err" || { cat "$TMP/sql.err" >&2; exit 1; }
done

run() { # one NATS each: all use the same subjects
  local rt="$1" enforce="$2" port
  port="$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
  "$NATS_BIN" -a 127.0.0.1 -p "$port" -js -sd "$TMP/js-$rt-$enforce" -l "$TMP/nats-$rt-$enforce.log" &
  local nats=$!
  for _ in $(seq 50); do (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && break; sleep 0.1; done
  local rc=0
  HITL_RUNTIME="$rt" HITL_ENFORCE="$enforce" NATS_URL="nats://127.0.0.1:$port" AURA_GATEWAY_BIN="$ROOT/target/debug/aura-gateway" \
    timeout 90 node deploy/dev/hitl-approval/e2e.js >"$TMP/$rt-$enforce.out" 2>&1 || rc=$?
  kill "$nats" 2>/dev/null || true
  return "$rc"
}
for rt in nodejs python; do
  for enforce in on shadow; do run "$rt" "$enforce" & PIDS+=($!); done
done
rc=0
for p in "${PIDS[@]}"; do wait "$p" || rc=1; done
cat "$TMP"/*.out
[[ "$rc" == 0 ]] || { echo "smoke-hitl-approval-e2e: FAIL" >&2; exit 1; }
echo "smoke-hitl-approval-e2e: PASS"
