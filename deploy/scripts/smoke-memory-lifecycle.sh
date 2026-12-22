#!/usr/bin/env bash
# Lab smoke: TTL drop · archive · object GC · content_ref guard · compliance.erase (from the Admin API on),
# through the real Pooler, on throwaway data.
# Creates its own database (aura_verify_<pid>) on the aura-pg cluster and drops it on exit.
# Never touches the product database, the aura-content bucket or NATS (fakes in these tests).
# Usage: bash deploy/scripts/smoke-memory-lifecycle.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${SMOKE_PG_PORT:-15433}"
ADMIN_PORT="${SMOKE_ADMIN_PORT:-15480}"
DBS=("aura_verify_$$")
# shellcheck source=throwaway-db-lib.sh
source "$ROOT/deploy/scripts/throwaway-db-lib.sh"
command -v node >/dev/null 2>&1 || fail "need node"
throwaway_up

echo "== control-admin (local process, same database) =="
ADMIN=""
ADMIN_LOG="$(mktemp)"
cleanup_extra() { [[ -z "$ADMIN" ]] || kill "$ADMIN" 2>/dev/null || true; rm -f "$ADMIN_LOG"; }
PORT="$ADMIN_PORT" AURA_ADMIN_BEARER=smoke AURA_SECRETS_STORE=none NATS_URL= \
  node "$ROOT/services/control/admin-entrypoint.js" >"$ADMIN_LOG" 2>&1 &
ADMIN=$!
wait_port "$ADMIN_PORT"
kill -0 "$ADMIN" 2>/dev/null || { cat "$ADMIN_LOG" >&2; fail "control-admin did not start (port $ADMIN_PORT in use?)"; }

echo "== live tests =="
(cd "$ROOT" && AURA_ADMIN_URL="http://localhost:$ADMIN_PORT" \
  cargo test --no-fail-fast -p aura-memory -p aura-compliance-erase --test lifecycle_live --test archive_live --test erase_live -- --ignored --test-threads=1)
echo "smoke-memory-lifecycle: PASS"
