#!/usr/bin/env bash
# Lab: apply Streamable HTTP MCP bridge for PuppyGraph (node → /submitCypher).
set -euo pipefail
DIR="$(cd "$(dirname "$0")/mcp-bridge" && pwd)"
NS="${PUPPYGRAPH_NAMESPACE:-puppygraph}"

kubectl -n "$NS" create configmap puppygraph-mcp-bridge \
  --from-file=server.js="$DIR/server.js" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f "$DIR/k8s.yaml"
kubectl -n "$NS" rollout status deploy/puppygraph-mcp --timeout=180s

if kubectl -n aura exec deploy/aura-control-admin -- \
  wget -qO- --timeout=5 http://puppygraph-mcp.puppygraph.svc.cluster.local/health >/dev/null 2>&1; then
  echo "apply-mcp-bridge: health PASS (via aura-control-admin)"
else
  kubectl -n "$NS" run mcp-health --rm -i --restart=Never --image=curlimages/curl:8.14.1 -- \
    curl -fsS http://puppygraph-mcp.puppygraph.svc.cluster.local/health
  echo
  echo "apply-mcp-bridge: health PASS (via ephemeral curl)"
fi
