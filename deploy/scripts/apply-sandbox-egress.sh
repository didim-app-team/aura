#!/usr/bin/env bash
# Egress allowlist for every pod in the Function namespace (deploy/docs/mcp-bundle-isolation.md).
# The API server is reached by node address, which differs per cluster, so its rule is written here.
# Usage: apply-sandbox-egress.sh [--print]   (--print: show the manifests, change nothing)
# Undo:  kubectl -n default delete networkpolicy -l aura.sandbox/role=egress-allowlist
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

api_policy() {
  local ips port
  ips="$(kubectl -n default get endpointslices -l kubernetes.io/service-name=kubernetes \
    -o jsonpath='{range .items[*].endpoints[*]}{.addresses[0]}{"\n"}{end}' | sort -u)"
  port="$(kubectl -n default get endpointslices -l kubernetes.io/service-name=kubernetes \
    -o jsonpath='{.items[0].ports[0].port}')"
  [[ -n "$ips" && -n "$port" ]] || { echo "FAIL: cannot find the API server address" >&2; return 1; }
  cat <<YAML
---
# Fission fetcher (Packages) and mcp-invoke (input secrets).
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: aura-sandbox-egress-k8s-api
  namespace: default
  labels:
    app.kubernetes.io/part-of: aura
    aura.sandbox/role: egress-allowlist
spec:
  podSelector: {}
  policyTypes:
    - Egress
  egress:
    - to:
$(for ip in $ips; do printf '        - ipBlock:\n            cidr: %s/32\n' "$ip"; done)
      ports:
        - protocol: TCP
          port: $port
YAML
}

# Built in full first: a policy set without the API rule would cut the fetcher off.
manifests="$(kubectl kustomize "$ROOT/deploy/k8s/sandbox-egress" && api_policy)"
if [[ "${1:-}" == --print ]]; then
  printf '%s\n' "$manifests"
  exit 0
fi
printf '%s\n' "$manifests" | kubectl apply -f -
# Replaced: it selected a label no pod had, in a namespace where no bundle runs.
kubectl -n aura delete networkpolicy/aura-sandbox-egress-allowlist configmap/aura-mcp-egress-hosts --ignore-not-found
# Replaced by aura-egress-proxy: it opened every public address on 443.
kubectl -n default delete networkpolicy/aura-sandbox-egress-external-https --ignore-not-found
echo "apply-sandbox-egress: PASS"
