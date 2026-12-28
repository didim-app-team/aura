#!/usr/bin/env bash
# Apply control-admin + Admin UI images to ns aura (Pooler + baked nginx).
# Prerequisites: aura ns · aura-pg-pooler · aura-pg-dsn · aura-pg-app · docker.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
need() { command -v "$1" >/dev/null 2>&1 || { echo "need $1" >&2; exit 1; }; }
need kubectl
need python3
need docker

# A restored database stays closed until its erasures ran again.
bash "$ROOT/deploy/scripts/restore-gate.sh"

# Non-destructive ensure only (CREATE IF NOT EXISTS). Lab wipe: init-control-meta.sh.
bash "$ROOT/deploy/scripts/apply-control-ddl.sh"

echo "== images =="
bash "$ROOT/deploy/scripts/build-admin-images.sh"

echo "== retire code ConfigMaps =="
kubectl -n aura delete configmap \
  aura-control-admin-app aura-admin-ui-dist aura-admin-ui-nginx \
  --ignore-not-found

echo "== apply kustomize =="
bash "$ROOT/deploy/scripts/ensure-hmac-secret.sh"
kubectl apply -k "$ROOT/deploy/k8s/control-admin"
kubectl apply -k "$ROOT/deploy/k8s/admin-ui"

# control-admin SA needs list/get/create/update on default Secrets.
# Apply RBAC only — mcp-secrets kustomize would rewrite placeholder Secret values.
echo "== control-admin secrets RBAC =="
kubectl apply -f "$ROOT/deploy/k8s/mcp-secrets/rbac-control-admin-secrets.yaml"
# Bundle input secrets ns + RBAC (no Secret values in this kustomize).
kubectl apply -k "$ROOT/deploy/k8s/mcp-input-secrets"

# Lab: bake just built :local (kustomize pins ghcr sha-* which may be unpullable offline).
# :local tag is unchanged across rebuilds → must restart or pods keep stale layers.
echo "== pin local images =="
kubectl -n aura set image deploy/aura-control-admin control-admin=aura/control-admin:local
kubectl -n aura set image deploy/aura-admin-ui admin-ui=aura/admin-ui:local
kubectl -n aura set env deploy/aura-control-admin AURA_EVAL_JOB_IMAGE=aura/eval-job:local
kubectl -n aura rollout restart deploy/aura-control-admin deploy/aura-admin-ui

echo "== rollout =="
kubectl -n aura rollout status deploy/aura-control-admin --timeout=180s
kubectl -n aura rollout status deploy/aura-admin-ui --timeout=120s

echo
echo "apply-admin-ui: PASS"
echo "  port-forward: kubectl -n aura port-forward svc/aura-admin-ui 18080:8080"
echo "  open http://localhost:18080/chat/  (Chat UI bake)"
echo "  Bearer=ops-dev-token (ops /v1)"
