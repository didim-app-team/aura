#!/usr/bin/env bash
# Lab: apply sql-mcp 1-pod from GitHub Release linux binary (aarch64|x86_64). Not apply-product.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
NS="${SQL_MCP_NAMESPACE:-sql-mcp}"
DW_URL="${SQL_MCP_TARGET_DW_URL:-}"

if [[ -z "$DW_URL" ]]; then
  echo "set SQL_MCP_TARGET_DW_URL (postgres://… — never commit)" >&2
  exit 1
fi

kubectl create ns "$NS" --dry-run=client -o yaml | kubectl apply -f -

kubectl -n "$NS" create secret generic sql-mcp-targets \
  --from-literal=dw_url="$DW_URL" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl -n "$NS" create configmap sql-mcp-config \
  --from-file=config.toml="$DIR/config.toml" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f "$DIR/deployment.yaml"
kubectl -n "$NS" rollout status deploy/sql-mcp --timeout=300s

if kubectl -n aura exec deploy/aura-control-admin -- \
  wget -qO- --timeout=5 http://sql-mcp.sql-mcp.svc.cluster.local:8080/health >/dev/null 2>&1; then
  echo "apply-engine: /health PASS (via aura-control-admin)"
else
  kubectl -n "$NS" run sql-mcp-health --rm -i --restart=Never --image=curlimages/curl:8.14.1 -- \
    curl -fsS http://sql-mcp.sql-mcp.svc.cluster.local:8080/health
  echo
  echo "apply-engine: /health PASS (via ephemeral curl)"
fi
