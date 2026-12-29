#!/usr/bin/env bash
# Lab: ensure local_auth DDL + build aura/auth:local + apply kustomize + set image local.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

need kubectl
need docker
need python3

# A restored database stays closed until its erasures ran again.
bash "$ROOT/deploy/scripts/restore-gate.sh"

SQL="$ROOT/deploy/sql/control_local_auth.sql"
[[ -f "$SQL" ]] || fail "missing $SQL"

PASS="$(kubectl -n "$NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
POD="aura-local-auth-apply-$$"
cleanup() { kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "== DDL local_auth =="
kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- sleep 180 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null
kubectl -n "$NS" cp "$SQL" "$POD:/tmp/control_local_auth.sql"
kubectl -n "$NS" exec "$POD" -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_local_auth.sql
ok "DDL"

echo "== docker build aura/auth:local =="
docker build -f "$ROOT/services/auth/Dockerfile" -t aura/auth:local "$ROOT"
ok "image"

echo "== apply kustomize =="
AURA_NS="$NS" bash "$ROOT/deploy/scripts/ensure-hmac-secret.sh"
kubectl apply -k "$ROOT/deploy/k8s/auth"
# :local tag unchanged across rebuilds → restart so pods pick new layers.
kubectl -n "$NS" set image deploy/aura-auth auth=aura/auth:local
kubectl -n "$NS" rollout restart deploy/aura-auth
kubectl -n "$NS" rollout status deploy/aura-auth --timeout=180s
ok "deploy"

echo "apply-local-auth: PASS"
echo "  smoke: AURA_AUTH_SMOKE_LIVE=1 bash deploy/scripts/smoke-local-auth.sh"
