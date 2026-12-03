#!/usr/bin/env bash
# Lab: apply PuppyGraph Developer 1-pod (ns puppygraph). Not apply-product.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
NS="${PUPPYGRAPH_NAMESPACE:-puppygraph}"
USER="${PUPPYGRAPH_USERNAME:-puppygraph}"
PASS="${PUPPYGRAPH_PASSWORD:-}"

if [[ -z "$PASS" ]]; then
  echo "set PUPPYGRAPH_PASSWORD (non-default lab secret)" >&2
  exit 1
fi

kubectl create ns "$NS" --dry-run=client -o yaml | kubectl apply -f -

kubectl -n "$NS" create secret generic puppygraph-creds \
  --from-literal=username="$USER" \
  --from-literal=password="$PASS" \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f "$DIR/deployment.yaml"
kubectl -n "$NS" rollout status deploy/puppygraph --timeout=600s

# Prefer in-cluster probe; fall back to ephemeral curl.
if kubectl -n aura exec deploy/aura-control-admin -- \
  wget -qO- --timeout=5 http://puppygraph.puppygraph.svc.cluster.local:8081/readyz >/dev/null 2>&1; then
  echo "apply-engine: /readyz PASS (via aura-control-admin)"
else
  kubectl -n "$NS" run pg-ready --rm -i --restart=Never --image=curlimages/curl:8.14.1 -- \
    curl -fsS http://puppygraph.puppygraph.svc.cluster.local:8081/readyz
  echo
  echo "apply-engine: /readyz PASS (via ephemeral curl)"
fi
