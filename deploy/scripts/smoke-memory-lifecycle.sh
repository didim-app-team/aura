#!/usr/bin/env bash
# Lab smoke: TTL drop · archive · object GC · content_ref guard · embeddings and vector recall (real model
# through a local LLM Gateway) · compliance.erase (from the Admin API on),
# through the real Pooler, on throwaway data.
# Creates its own database (aura_verify_<pid>) on the aura-pg cluster and drops it on exit.
# Never touches the product database, the aura-content bucket or NATS (fakes in these tests).
# Usage: bash deploy/scripts/smoke-memory-lifecycle.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${SMOKE_PG_PORT:-15433}"
ADMIN_PORT="${SMOKE_ADMIN_PORT:-15480}"
GW_PORT="${SMOKE_GATEWAY_PORT:-15481}"
MODEL_PORT="${SMOKE_MODEL_PORT:-15482}"
DBS=("aura_verify_$$")
# shellcheck source=throwaway-db-lib.sh
source "$ROOT/deploy/scripts/throwaway-db-lib.sh"
command -v node >/dev/null 2>&1 || fail "need node"
throwaway_up

echo "== control-admin (local process, same database) =="
ADMIN=""
ADMIN_LOG="$(mktemp)"
GW="" MODEL="" GW_CONF="$(mktemp)"
cleanup_extra() {
  local p
  for p in $ADMIN $GW $MODEL; do kill "$p" 2>/dev/null || true; done
  rm -f "$ADMIN_LOG" "$GW_CONF"
}
PORT="$ADMIN_PORT" AURA_ADMIN_BEARER=smoke AURA_SECRETS_STORE=none NATS_URL= \
  node "$ROOT/services/control/admin-entrypoint.js" >"$ADMIN_LOG" 2>&1 &
ADMIN=$!
wait_port "$ADMIN_PORT"
kill -0 "$ADMIN" 2>/dev/null || { cat "$ADMIN_LOG" >&2; fail "control-admin did not start (port $ADMIN_PORT in use?)"; }

echo "== LLM Gateway (local process, lab embedding model) =="
(cd "$ROOT" && cargo build -q -p aura-llm-gateway)
kubectl -n "${EMBED_NS:-infra}" port-forward "svc/${EMBED_SVC:-infra-embedding}" "$MODEL_PORT:80" >/dev/null 2>&1 &
MODEL=$!
wait_port "$MODEL_PORT"
echo '{"providers":[],"embeddings":{"kind":"openai","model":"BAAI/bge-m3","baseUrl":"http://localhost:'"$MODEL_PORT"'/v1"}}' >"$GW_CONF"
PORT="$GW_PORT" AURA_LLM_PROVIDERS_FILE="$GW_CONF" "$ROOT/target/debug/aura-llm-gateway" >/dev/null 2>&1 &
GW=$!
wait_port "$GW_PORT"
kill -0 "$GW" 2>/dev/null || fail "LLM Gateway did not start (port $GW_PORT in use?)"

echo "== live tests =="
(cd "$ROOT" && AURA_ADMIN_URL="http://localhost:$ADMIN_PORT" AURA_LLM_GATEWAY_URL="http://localhost:$GW_PORT" \
  cargo test --no-fail-fast -p aura-memory -p aura-compliance-erase --test lifecycle_live --test archive_live --test embed_live --test graph_live --test erase_live -- --ignored --test-threads=1)
echo "smoke-memory-lifecycle: PASS"
