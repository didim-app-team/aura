#!/usr/bin/env bash
# Static gate: Core queue-group in-flight → KEDA metrics-api (ARCHITECTURE §4.2).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }

ARCH="$ROOT/ARCHITECTURE.md"
DESIGN="$ROOT/services/nats-rpc-bridge/DESIGN.md"
ROADMAP="$ROOT/ROADMAP.md"
LIB="$ROOT/services/nats-rpc-bridge/src/lib.rs"
DEP="$ROOT/deploy/k8s/nats-rpc-bridge/deployment.yaml"
SVC="$ROOT/deploy/k8s/nats-rpc-bridge/service.yaml"
SO="$ROOT/deploy/k8s/nats-rpc-bridge/scaledobject.yaml"
KUST="$ROOT/deploy/k8s/nats-rpc-bridge/kustomization.yaml"

[[ -f "$ARCH" ]] || fail "missing ARCHITECTURE.md"
grep -Eq 'metrics-api' "$ARCH" || fail "ARCHITECTURE must name KEDA metrics-api for Core queue-group"
grep -Eq 'minReplicaCount ≥ 2|minReplicaCount >= 2|min≥2|min >= 2' "$ARCH" \
  || fail "ARCHITECTURE must require minReplicaCount ≥ 2 for Core bridge scale"
grep -Eqi 'scale-to-zero 금지|scale-to-zero forbidden|scale-to-zero 금지' "$ARCH" \
  || grep -q 'minReplicaCount ≥ 2' "$ARCH" \
  || fail "ARCHITECTURE must forbid Core scale-to-zero"

grep -q 'metrics-api' "$DESIGN" || fail "DESIGN must document metrics-api"
grep -q '/metrics/json' "$DESIGN" || fail "DESIGN must document /metrics/json"
grep -q 'check-nats-rpc-bridge-scale.sh' "$DESIGN" || fail "DESIGN Commands must list this check"

grep -Eq 'metrics-api|in-flight' "$ROADMAP" || fail "ROADMAP must record sync RPC scale decision"

grep -q 'fn metrics_json' "$LIB" || fail "lib must define metrics_json"
grep -q 'serve_metrics' "$LIB" || fail "lib must serve metrics HTTP"
grep -q '/metrics/json' "$LIB" || fail "lib must route /metrics/json"

[[ -f "$DEP" ]] || fail "missing deployment"
grep -Eq 'replicas:[[:space:]]*[2-9]|replicas:[[:space:]]*[1-9][0-9]' "$DEP" \
  || fail "rpc-bridge Deployment must set replicas≥2"
grep -q 'METRICS_ADDR' "$DEP" || fail "deployment must set METRICS_ADDR"
grep -q 'containerPort: 8080' "$DEP" || fail "deployment must expose metrics port 8080"

[[ -f "$SVC" ]] || fail "missing service.yaml"
grep -q 'name: aura-nats-rpc-bridge' "$SVC" || fail "service must be aura-nats-rpc-bridge"
grep -q 'port: 8080' "$SVC" || fail "service must expose 8080"

[[ -f "$SO" ]] || fail "missing scaledobject.yaml"
grep -q 'kind: ScaledObject' "$SO" || fail "scaledobject must be ScaledObject"
grep -q 'type: metrics-api' "$SO" || fail "ScaledObject trigger must be metrics-api"
grep -q 'minReplicaCount: 2' "$SO" || fail "ScaledObject must set minReplicaCount: 2"
grep -q 'valueLocation: inflight' "$SO" || fail "ScaledObject must read inflight"
grep -q 'aggregateFromKubeServiceEndpoints' "$SO" || fail "ScaledObject must aggregate endpoints"
grep -q 'aggregationType: sum' "$SO" || fail "ScaledObject aggregation must be sum"
if grep -qi 'nats-jetstream' "$SO"; then
  fail "Core ScaledObject must not use nats-jetstream"
fi

grep -q 'service.yaml' "$KUST" || fail "kustomization must include service.yaml"
grep -q 'scaledobject.yaml' "$KUST" || fail "kustomization must include scaledobject.yaml"

(cd "$ROOT" && cargo test -p aura-nats-rpc-bridge --quiet) || fail "cargo test rpc-bridge failed"

echo "check-nats-rpc-bridge-scale: PASS"
