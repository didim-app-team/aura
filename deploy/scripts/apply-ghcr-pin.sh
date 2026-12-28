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
# Phoenix schema migrate Job (UI at 1 replica) before the ingester, which pauses until the revision matches.
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/ensure-phoenix-secret.sh"
kubectl apply -k "$ROOT/deploy/k8s/phoenix"
kubectl apply -k "$ROOT/deploy/k8s/otlp-ingester"

echo "== sandbox egress + agent checkpoint DSN =="
bash "$ROOT/deploy/scripts/apply-sandbox-egress.sh"
bash "$ROOT/deploy/scripts/ensure-agent-checkpoint-dsn.sh"
# The Functions mount ConfigMap aura-hitl and do not start without it. Keeps an existing key and flag.
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/ensure-hitl-signing.sh"
# Fission Secret is required even while OpenBao values are empty (placeholder).
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/ensure-openbao-function-secret.sh"
kubectl apply -f "$ROOT/deploy/k8s/agent-invoke/function.yaml"
kubectl apply -f "$ROOT/deploy/k8s/agent-invoke-py/function.yaml"

# Before the images: the Gateway does not start without the login key.
echo "== login token key + approval key =="
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/ensure-hmac-secret.sh"
kubectl -n "$AURA_NS" patch deploy aura-gateway --type strategic -p '{"spec":{"template":{"spec":{"containers":[{"name":"gateway","env":[{"name":"AURA_HITL_SIGNING_KEY","valueFrom":{"secretKeyRef":{"name":"aura-hitl-signing","key":"AURA_HITL_SIGNING_KEY","optional":true}}}]}]}}}}'

# Pin retags images only. OpenBao Transit env is on the control-admin manifest.
echo "== control-admin manifest (AURA_OPENBAO_*) =="
kubectl apply -k "$ROOT/deploy/k8s/control-admin"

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
EVAL_IMG="$(ghcr_image "$(ghcr_package_for_local eval-job)" "$TAG")"
if kubectl -n "$AURA_NS" get deploy aura-control-admin >/dev/null 2>&1; then
  kubectl -n "$AURA_NS" set env deploy/aura-control-admin "AURA_EVAL_JOB_IMAGE=${EVAL_IMG}"
  echo "OK: control-admin AURA_EVAL_JOB_IMAGE → ${EVAL_IMG}"
fi

if [[ "$NO_ROLLOUT" -eq 0 ]]; then
  echo "== rollout aura-gateway =="
  kubectl -n "$AURA_NS" rollout status deploy/aura-gateway --timeout=300s
fi

# GHCR pin does not change Fission Packages. agent-invoke A2A/checkpoint code lives in archive.zip.
echo "== agent-invoke Function archives =="
STORAGESVC_URL="${STORAGESVC_URL:-http://storagesvc.fission.svc/v1/archive}"
apply_pkg_zip_storagesvc() {
  local name="$1" env="$2" zip="$3" class="$4" svc="$5"
  [[ -f "$zip" ]] || { echo "FAIL: missing $zip" >&2; exit 1; }
  local sum id_json id url upod
  sum="$(python3 - "$zip" <<'PY'
import hashlib, pathlib, sys
print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())
PY
)"
  upod="aura-pkg-up-${name}-$$"
  kubectl -n "$AURA_NS" delete pod "$upod" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  kubectl -n "$AURA_NS" run "$upod" --restart=Never --image="${AURA_CURL_IMAGE:-curlimages/curl:8.5.0}" \
    --command -- sleep 120 >/dev/null
  kubectl -n "$AURA_NS" wait --for=condition=Ready "pod/$upod" --timeout=90s >/dev/null
  kubectl -n "$AURA_NS" cp "$zip" "$upod:/tmp/pkg.zip" >/dev/null
  id_json="$(kubectl -n "$AURA_NS" exec "$upod" -- sh -c \
    "SZ=\$(wc -c </tmp/pkg.zip | tr -d ' '); curl -sS -X POST '$STORAGESVC_URL' -H \"X-File-Size: \$SZ\" -F \"uploadfile=@/tmp/pkg.zip;filename=${name}.zip\"")"
  kubectl -n "$AURA_NS" delete pod "$upod" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  id="$(python3 -c 'import json,sys; print(json.loads(sys.argv[1])["id"])' "$id_json")"
  [[ -n "$id" ]] || { echo "FAIL: storagesvc upload $name → $id_json" >&2; exit 1; }
  url="${STORAGESVC_URL}?id=${id}"
  python3 - "$name" "$env" "$url" "$sum" "$class" "$svc" <<'PY' | kubectl apply --server-side --force-conflicts -f -
import sys
name, env, url, checksum, clazz, svc = sys.argv[1:7]
print(f"""apiVersion: fission.io/v1
kind: Package
metadata:
  name: {name}
  namespace: default
  labels:
    aura.runtime/class: {clazz}
    aura.service: {svc}
    app.kubernetes.io/part-of: aura
    app.kubernetes.io/name: {name}
spec:
  environment:
    name: {env}
    namespace: default
  deployment:
    type: url
    url: {url}
    checksum:
      type: sha256
      sum: {checksum}
""")
PY
  echo "OK: package $name (storagesvc url)"
}
apply_pkg_zip_storagesvc aura-agent-invoke aura-nodejs-async \
  "$ROOT/deploy/k8s/agent-invoke/archive.zip" async agent-invoke
# The committed zip is amd64 (production). Other nodes (e.g. arm64 lab) need native wheels for their own
# architecture, or the Function fails to import (uuid_utils). Build that copy outside the tree.
PY_ZIP="$ROOT/deploy/k8s/agent-invoke-py/archive.zip"
PLATFORM="$(cluster_target_platform)"
if [[ "$PLATFORM" != linux/amd64 ]]; then
  PY_ZIP="$(mktemp -d)/agent-invoke-py.zip"
  echo "== agent-invoke-py archive for $PLATFORM =="
  AURA_TARGET_PLATFORM="$PLATFORM" AURA_ARCHIVE_OUT="$PY_ZIP" \
    bash "$ROOT/deploy/scripts/build-agent-invoke-python-archive.sh"
fi
apply_pkg_zip_storagesvc aura-agent-invoke-py aura-python-async \
  "$PY_ZIP" async agent-invoke
# Without this the old code keeps answering until its pods have been idle long enough.
AURA_NS="$AURA_NS" bash "$ROOT/deploy/scripts/refresh-functions.sh" aura-agent-invoke aura-agent-invoke-py

echo "apply-ghcr-pin: PASS (${TAG})"
