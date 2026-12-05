#!/usr/bin/env bash
# Live aura.rpc.gateway.quota — docs + Gateway + rpc-bridge + control-admin wiring.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ARCH="$ROOT/ARCHITECTURE.md"
ADMIN_DOC="$ROOT/deploy/docs/admin-ui.md"
FQ="$ROOT/deploy/docs/gateway-fair-queue.md"
BRIDGE="$ROOT/services/nats-rpc-bridge/src/lib.rs"
ENTRY="$ROOT/services/control/admin-entrypoint.js"
QUOTA_RPC="$ROOT/services/control/quota-rpc.js"
CTRL_DEP="$ROOT/deploy/k8s/control-admin/deployment.yaml"
GW_MAIN="$ROOT/services/gateway/src/main.rs"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

grep -Eq 'aura\.rpc\.gateway\.quota' "$ARCH" || fail "ARCHITECTURE §3.3 must list aura.rpc.gateway.quota"
grep -Eqi 'rpc-bridge|nats-rpc-bridge' "$ADMIN_DOC" || fail "admin-ui.md must show rpc-bridge hop"
grep -Eq 'aura\.rpc\.gateway\.quota' "$FQ" || fail "fair-queue doc must name quota RPC"

grep -Eq 'aura\.rpc\.gateway\.quota' "$BRIDGE" || fail "rpc-bridge must map gateway.quota"
grep -Eq 'GATEWAY_QUOTA_URL|DEFAULT_GATEWAY_QUOTA_URL' "$BRIDGE" || fail "rpc-bridge must define GATEWAY_QUOTA_URL"
grep -Eq 'quota-rpc|createQuotaRpc|NATS_URL' "$ENTRY" || fail "admin-entrypoint must wire quotaRpc/NATS"
grep -Eq 'aura\.rpc\.gateway\.quota' "$QUOTA_RPC" || fail "quota-rpc.js must request subject"
grep -Eq 'NATS_URL' "$CTRL_DEP" || fail "control-admin Deployment must set NATS_URL"
grep -Eq '"/rpc"|/rpc' "$GW_MAIN" || fail "gateway main must expose POST /rpc"

(cd "$ROOT" && cargo test -p aura-gateway --offline -- quota_rpc_get peek_defaults reset_counters) \
  || fail "aura-gateway quota tests failed"
(cd "$ROOT" && cargo test -p aura-nats-rpc-bridge --offline -- service_url mapping_parity) \
  || fail "rpc-bridge subject tests failed"
node "$ROOT/services/control/quota-rpc.selftest.js" || fail "quota-rpc.selftest failed"
node "$ROOT/services/control/admin-http.selftest.js" || fail "admin-http.selftest failed"

ok "gateway quota RPC wiring"
echo "check-gateway-quota-rpc: PASS"
