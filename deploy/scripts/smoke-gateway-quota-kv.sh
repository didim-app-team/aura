#!/usr/bin/env bash
# Gateway quota counters on a throwaway local nats-server: restart, races between two Gateways,
# expiry, outage. No cluster.
# Needs: cargo · nats-server (or NATS_SERVER_BIN).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export NATS_SERVER_BIN="${NATS_SERVER_BIN:-nats-server}"
command -v "$NATS_SERVER_BIN" >/dev/null || { echo "need nats-server (NATS_SERVER_BIN)" >&2; exit 1; }

cd "$ROOT"
cargo test -p aura-gateway --test quota_kv -- --ignored
echo "smoke-gateway-quota-kv: PASS"
