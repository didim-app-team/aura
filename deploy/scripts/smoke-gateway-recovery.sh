#!/usr/bin/env bash
# The Gateway without NATS at the start, through an outage, and after many runs; what the services log.
# On a throwaway local nats-server, no cluster. Needs: cargo · nats-server (or NATS_SERVER_BIN).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export NATS_SERVER_BIN="${NATS_SERVER_BIN:-nats-server}"
command -v "$NATS_SERVER_BIN" >/dev/null || { echo "need nats-server (NATS_SERVER_BIN)" >&2; exit 1; }

cd "$ROOT"
cargo test -p aura-gateway -p aura-nats-rpc-bridge -p aura-auth --test recovery --test logs -- --include-ignored
echo "smoke-gateway-recovery: PASS"
