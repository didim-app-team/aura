#!/usr/bin/env bash
# Apply product workloads (not deploy/dev smoke). Requires install-runtime + install-pg-pooler.
# Shared Fission Environments: agent/mcp only (async/sync poolmgr).
# Sync: rpc-bridge → Deployment Service (recall/resolve) or Fission (mcp.tool).
# Memory: capture/erase=JetStream Deployment; batch=CronJob only; recall/resolve=Service HTTP.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
need() { command -v "$1" >/dev/null 2>&1 || { echo "need $1" >&2; exit 1; }; }
need kubectl
need python3
need zip
need unzip

# Fission default: zip → storagesvc → Package deployment.type=url (not CRD literal; ≤256Ki).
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
  kubectl -n aura delete pod "$upod" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  kubectl -n aura run "$upod" --restart=Never --image="${AURA_CURL_IMAGE:-curlimages/curl:8.5.0}" \
    --command -- sleep 120 >/dev/null
  kubectl -n aura wait --for=condition=Ready "pod/$upod" --timeout=90s >/dev/null
  kubectl -n aura cp "$zip" "$upod:/tmp/pkg.zip" >/dev/null
  id_json="$(kubectl -n aura exec "$upod" -- sh -c \
    "SZ=\$(wc -c </tmp/pkg.zip | tr -d ' '); curl -sS -X POST '$STORAGESVC_URL' -H \"X-File-Size: \$SZ\" -F \"uploadfile=@/tmp/pkg.zip;filename=${name}.zip\"")"
  kubectl -n aura delete pod "$upod" --ignore-not-found --wait=false >/dev/null 2>&1 || true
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

echo "== build agent/mcp archives + hardcoded memory images =="
bash "$ROOT/deploy/scripts/build-agent-invoke-archive.sh"
bash "$ROOT/deploy/scripts/build-mcp-invoke-archive.sh"
bash "$ROOT/deploy/scripts/build-agent-invoke-python-archive.sh"
bash "$ROOT/deploy/scripts/build-mcp-invoke-python-archive.sh"
bash "$ROOT/deploy/scripts/build-hardcoded-memory-images.sh" \
  || echo "WARN: docker build hardcoded images deferred (need docker)"

echo "== task-bridge JetStream consumers (AckWait≥150s) =="
bash "$ROOT/deploy/scripts/ensure-task-bridge-consumers.sh" \
  || echo "WARN: ensure-task-bridge-consumers deferred — bridge jsm ensure on start"

echo "== nats-rpc-bridge + nats-task-bridge (ns aura; baked images) =="
# Images: bash deploy/scripts/build-nats-bridge-images.sh (load into cluster as needed).
kubectl apply -k "$ROOT/deploy/k8s/nats-rpc-bridge"
kubectl apply -k "$ROOT/deploy/k8s/nats-task-bridge"
# Legacy ConfigMap mount retired (M3.6).
kubectl -n aura delete configmap aura-nats-rpc-bridge-app --ignore-not-found

echo "== control DDL (compliance_erase.sql in the memory step reads these tables) =="
bash "$ROOT/deploy/scripts/apply-control-ddl.sh"

echo "== memory + agent_checkpoints DDL (Pooler ensure; rows preserved) =="
bash "$ROOT/deploy/scripts/apply-memory-ddl.sh"

echo "== tool approval key + settings (before the Gateway and the Functions) =="
bash "$ROOT/deploy/scripts/ensure-hitl-signing.sh"

echo "== login token key (before auth, control-admin and the Gateway) =="
bash "$ROOT/deploy/scripts/ensure-hmac-secret.sh"

echo "== phoenix UI keys (before deploy/k8s/phoenix) =="
bash "$ROOT/deploy/scripts/ensure-phoenix-secret.sh"

echo "== product kustomize =="
PRODUCT=(
  gateway
  llm-gateway
  memory-capture
  memory-recall
  memory-archive
  memory-ttl
  memory-object-gc
  memory-embed-job
  control-resolve
  egress-proxy
  compliance-erase
  phoenix
  otlp-ingester
  eval-job
)
for name in "${PRODUCT[@]}"; do
  echo "-- $name"
  kubectl apply -k "$ROOT/deploy/k8s/$name"
done

echo "== prune retired store/embed + batch always-on Deployments (CronJob-only batch) =="
kubectl -n aura delete deploy/aura-memory-store deploy/aura-memory-embed \
  deploy/aura-memory-ttl deploy/aura-memory-consolidate \
  deploy/aura-memory-archive deploy/aura-memory-object-gc \
  --ignore-not-found --wait=false
# consolidate type-promotion CronJob retired (capture topic LTM)
kubectl -n aura delete cronjob/aura-memory-consolidate-cron --ignore-not-found --wait=false

echo "== rustfs (aura-content) =="
kubectl apply -k "$ROOT/deploy/k8s/rustfs"

echo "== control-admin + admin-ui (Pooler DDL + SPA) =="
bash "$ROOT/deploy/scripts/apply-admin-ui.sh"

# Idempotent: apply-admin-ui also applies this, keep product path explicit.
echo "== control-admin secrets RBAC =="
kubectl apply -f "$ROOT/deploy/k8s/mcp-secrets/rbac-control-admin-secrets.yaml"
# Bundle input secrets ns + RBAC (no Secret values in this kustomize).
kubectl apply -k "$ROOT/deploy/k8s/mcp-input-secrets"

echo "== aura-auth (local AuthN edge) =="
bash "$ROOT/deploy/scripts/apply-local-auth.sh"

# Service must exist even at replicas=0 — admin-ui nginx resolves oauth2 upstream at start.
echo "== oauth2-proxy (lab replicas=0; IdP Secret optional) =="
kubectl apply -k "$ROOT/deploy/k8s/oauth2-proxy"

# The Environments send external HTTPS to the proxy: it must be up first.
kubectl -n aura rollout status deploy/aura-egress-proxy --timeout=180s
echo "== shared runtime Environments (nodejs + python) =="
kubectl apply -k "$ROOT/deploy/k8s/runtime-envs"

echo "== egress allowlist for the Function namespace =="
bash "$ROOT/deploy/scripts/apply-sandbox-egress.sh"

echo "== agent checkpoint Pooler DSN (Function ns secret) =="
bash "$ROOT/deploy/scripts/ensure-agent-checkpoint-dsn.sh"

echo "== OpenBao Transit Function secret (placeholder until live OpenBao) =="
bash "$ROOT/deploy/scripts/ensure-openbao-function-secret.sh"

echo "== agent/mcp functions (task-bridge; no language MQT) =="
# Retire legacy agent/mcp MessageQueueTriggers (M3.6 multi-runtime).
kubectl -n default delete messagequeuetrigger.fission.io/aura-agent-invoke \
  messagequeuetrigger.fission.io/aura-mcp-invoke --ignore-not-found --wait=false 2>/dev/null || true
kubectl apply -f "$ROOT/deploy/k8s/agent-invoke/function.yaml"
kubectl apply -f "$ROOT/deploy/k8s/mcp-invoke/function.yaml"
kubectl apply -f "$ROOT/deploy/k8s/mcp-invoke-rpc/function.yaml"
kubectl apply -f "$ROOT/deploy/k8s/agent-invoke-py/function.yaml"
kubectl apply -f "$ROOT/deploy/k8s/mcp-invoke-py/function.yaml"
kubectl apply -f "$ROOT/deploy/k8s/mcp-invoke-rpc-py/function.yaml"

apply_pkg_zip_storagesvc aura-agent-invoke aura-nodejs-async \
  "$ROOT/deploy/k8s/agent-invoke/archive.zip" async agent-invoke
apply_pkg_zip_storagesvc aura-mcp-invoke aura-nodejs-async \
  "$ROOT/deploy/k8s/mcp-invoke/archive.zip" async mcp-invoke
apply_pkg_zip_storagesvc aura-mcp-invoke-rpc aura-nodejs-sync \
  "$ROOT/deploy/k8s/mcp-invoke-rpc/archive.zip" sync mcp-invoke
apply_pkg_zip_storagesvc aura-agent-invoke-py aura-python-async \
  "$ROOT/deploy/k8s/agent-invoke-py/archive.zip" async agent-invoke
apply_pkg_zip_storagesvc aura-mcp-invoke-py aura-python-async \
  "$ROOT/deploy/k8s/mcp-invoke-py/archive.zip" async mcp-invoke
apply_pkg_zip_storagesvc aura-mcp-invoke-rpc-py aura-python-sync \
  "$ROOT/deploy/k8s/mcp-invoke-rpc-py/archive.zip" sync mcp-invoke

echo "== Functions onto the new Packages and Environments =="
bash "$ROOT/deploy/scripts/refresh-functions.sh"

echo "== prune retired memory/control/compliance Fission CRDs =="
for fn in aura-memory-store aura-memory-capture aura-memory-embed aura-memory-recall \
  aura-memory-consolidate aura-memory-ttl aura-memory-archive aura-memory-object-gc \
  aura-control-resolve aura-compliance-erase; do
  kubectl -n default delete function.fission.io/"$fn" package.fission.io/"$fn" \
    messagequeuetrigger.fission.io/"$fn" --ignore-not-found --wait=false 2>/dev/null || true
done

echo "== prune legacy per-service Environments / *-rr / mcp RR ConfigMap =="
while read -r env; do
  [[ -z "$env" ]] && continue
  echo "delete $env"
  kubectl delete "$env" -n default --wait=false --ignore-not-found
done < <(kubectl get environment.fission.io -n default -o name 2>/dev/null \
  | grep -vE 'environment.fission.io/(aura-nodejs-async|aura-nodejs-sync|aura-python-async|aura-python-sync)$' || true)
for dep in aura-memory-recall-rr aura-control-resolve-rr aura-mcp-invoke-rr; do
  kubectl -n default delete deploy/"$dep" --ignore-not-found --wait=false
done
# Legacy newdeploy Warm for sync Functions (now poolmgr) — do not delete poolmgr-* deploys.
while read -r nd; do
  [[ -z "$nd" ]] && continue
  echo "delete $nd"
  kubectl -n default delete "$nd" --wait=false --ignore-not-found
done < <(kubectl -n default get deploy -o name 2>/dev/null \
  | grep -E 'newdeploy-aura-(memory-recall|control-resolve|mcp-invoke-rpc)-' || true)
kubectl -n default delete configmap aura-mcp-invoke-rr-app --ignore-not-found
# Legacy: gateway/bridge lived in default — move to aura
kubectl -n default delete deploy/aura-gateway svc/aura-gateway \
  deploy/aura-nats-rpc-bridge configmap/aura-nats-rpc-bridge-app \
  --ignore-not-found --wait=false

echo "== wait always-on (ns aura) =="
kubectl -n aura rollout status deploy/aura-gateway --timeout=180s
kubectl -n aura rollout status deploy/aura-llm-gateway --timeout=180s
kubectl -n aura rollout status deploy/aura-nats-rpc-bridge --timeout=240s

echo
echo "apply-product: done (gateway+bridge in aura; Fission in default; smoke under deploy/dev not applied)."
