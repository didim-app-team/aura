#!/usr/bin/env bash
# Pin aura product Deployments/CronJobs to ghcr.io/<owner>/aura-*:sha-<short>.
# Usage: bash deploy/scripts/apply-ghcr-pin.sh <git-sha|sha-short> [--no-rollout]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=ghcr-pin-lib.sh
source "$ROOT/deploy/scripts/ghcr-pin-lib.sh"

need() { command -v "$1" >/dev/null 2>&1 || { echo "need $1" >&2; exit 1; }; }
need kubectl

RAW_TAG="${1:-}"
NO_ROLLOUT=0
shift || true
for arg in "$@"; do
  case "$arg" in
    --no-rollout) NO_ROLLOUT=1 ;;
    *) echo "unknown arg: $arg" >&2; exit 1 ;;
  esac
done

[[ -n "$RAW_TAG" ]] || { echo "usage: $0 <git-sha|sha-short> [--no-rollout]" >&2; exit 1; }
TAG="$(normalize_image_tag "$RAW_TAG")"

echo "== control-admin secrets RBAC =="
kubectl apply -f "$ROOT/deploy/k8s/mcp-secrets/rbac-control-admin-secrets.yaml"
# Bundle input secrets ns + RBAC (no Secret values in this kustomize).
kubectl apply -k "$ROOT/deploy/k8s/mcp-input-secrets"

echo "== ensure pull secret name referenced: ${GHCR_PULL_SECRET} (ns ${AURA_NS}) =="
if ! kubectl -n "$AURA_NS" get secret "$GHCR_PULL_SECRET" >/dev/null 2>&1; then
  if [[ -n "${GHCR_READ_TOKEN:-}" ]]; then
    USERNAME="${GHCR_READ_USERNAME:-${GITHUB_ACTOR:-x-access-token}}"
    kubectl -n "$AURA_NS" create secret docker-registry "$GHCR_PULL_SECRET" \
      --docker-server=ghcr.io \
      --docker-username="$USERNAME" \
      --docker-password="$GHCR_READ_TOKEN" \
      --dry-run=client -o yaml | kubectl apply -f -
    echo "OK: created/applied secret/${GHCR_PULL_SECRET}"
  else
    echo "WARN: secret/${GHCR_PULL_SECRET} missing and GHCR_READ_TOKEN unset — ImagePullBackOff if node cache miss" >&2
  fi
fi

# Before the images: new code may write tables or read columns that only these scripts create.
# Additive ensures, so pinning an older tag afterwards stays safe.
echo "== DDL ensure (control + memory) =="
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/apply-control-ddl.sh"
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/apply-memory-ddl.sh"
# Reads source_meta.egress_hosts. Function pods use it only once the Environments name it.
kubectl apply -k "$ROOT/deploy/k8s/egress-proxy"

# Pinning patches images only; env changes (NATS_URL for the done/error events) come from the manifest.
echo "== memory batch CronJob + compliance-erase manifests =="
kubectl apply -k "$ROOT/deploy/k8s/memory-ttl"
kubectl apply -k "$ROOT/deploy/k8s/memory-object-gc"
kubectl apply -k "$ROOT/deploy/k8s/memory-embed-job"
kubectl apply -k "$ROOT/deploy/k8s/memory-archive"
# ServiceAccount + env: without them the worker cannot delete secrets and stays idle.
kubectl apply -k "$ROOT/deploy/k8s/compliance-erase"

echo "== pin workloads to tag ${TAG} =="
while IFS='|' read -r kind name container leaf; do
  [[ -n "$kind" ]] || continue
  pkg="$(ghcr_package_for_local "$leaf")"
  img="$(ghcr_image "$pkg" "$TAG")"
  if [[ "$kind" == deploy ]]; then
    if ! kubectl -n "$AURA_NS" get deploy "$name" >/dev/null 2>&1; then
      echo "skip missing deploy/${name}"
      continue
    fi
    kubectl -n "$AURA_NS" set image "deploy/${name}" "${container}=${img}"
    kubectl -n "$AURA_NS" patch deploy "$name" --type strategic -p \
      "{\"spec\":{\"template\":{\"spec\":{\"imagePullSecrets\":[{\"name\":\"${GHCR_PULL_SECRET}\"}]}}}}"
  else
    if ! kubectl -n "$AURA_NS" get cronjob "$name" >/dev/null 2>&1; then
      echo "skip missing cronjob/${name}"
      continue
    fi
    kubectl -n "$AURA_NS" patch cronjob "$name" --type strategic -p \
      "{\"spec\":{\"jobTemplate\":{\"spec\":{\"template\":{\"spec\":{\"imagePullSecrets\":[{\"name\":\"${GHCR_PULL_SECRET}\"}],\"containers\":[{\"name\":\"${container}\",\"image\":\"${img}\"}]}}}}}}"
  fi
  echo "OK: ${kind}/${name} → ${img}"
done < <(ghcr_workload_rows)

if [[ "$NO_ROLLOUT" -eq 0 ]]; then
  echo "== rollout aura-gateway =="
  kubectl -n "$AURA_NS" rollout status deploy/aura-gateway --timeout=300s
fi

echo "apply-ghcr-pin: PASS (${TAG})"
