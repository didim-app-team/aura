#!/usr/bin/env bash
# Register four tenant scaffolds via control-admin API (presign→PUT→sources→activate).
# A registered version is never uploaded again. If the scaffold changed since, this fails:
#   SCAFFOLD_VERSION=<new> bash deploy/scripts/register-scaffold-bundles.sh   (default 1; also the version the agents use)
# In-cluster DNS only: http://aura-control-admin.aura.svc.cluster.local:8080
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
ADMIN_BASE="${ADMIN_BASE:-http://aura-control-admin.${NS}.svc.cluster.local:8080}"
BEARER="${AURA_ADMIN_BEARER:-ops-dev-token}"
TENANT_ID="${AURA_TENANT_ID:-11111111-1111-4111-8111-111111111111}"
TENANT_NAME="${AURA_TENANT_NAME:-scaffold-lab}"
SCAFFOLD_VERSION="${SCAFFOLD_VERSION:-1}"
CURL_IMAGE="${SMOKE_GATEWAY_CURL_IMAGE:-curlimages/curl:8.5.0}"
NODE_IMAGE="${REGISTER_NODE_IMAGE:-node:22-alpine}"
POD=""
STAGE=""

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }
need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }

need kubectl
need node
need python3

cleanup() {
  if [[ -n "${POD:-}" ]]; then
    kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
  fi
  if [[ -n "${STAGE:-}" && -d "${STAGE:-}" ]]; then
    rm -rf "$STAGE"
  fi
}
trap cleanup EXIT

echo "== 0 sync scaffold zips =="
(cd "$ROOT/services/admin-ui" && node scripts/sync-scaffolds.cjs) || fail "sync-scaffolds failed"
ZIP_DIR="$ROOT/services/admin-ui/public/scaffolds"
[[ -f "$ZIP_DIR/mcp-nodejs.zip" ]] || fail "missing mcp-nodejs.zip"
[[ -f "$ZIP_DIR/mcp-python.zip" ]] || fail "missing mcp-python.zip"
[[ -f "$ZIP_DIR/agent-nodejs.zip" ]] || fail "missing agent-nodejs.zip"
[[ -f "$ZIP_DIR/agent-python.zip" ]] || fail "missing agent-python.zip"
ok "scaffold zips ready"

echo "== 1 control-admin Ready =="
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s \
  || fail "aura-control-admin not Ready"
ok "aura-control-admin Ready · base=$ADMIN_BASE"

STAGE=$(mktemp -d)
cp "$ZIP_DIR/mcp-nodejs.zip" "$STAGE/mcp-nodejs.zip"
cp "$ZIP_DIR/mcp-nodejs/config.schema.json" "$STAGE/mcp-nodejs.schema.json"
cp "$ZIP_DIR/mcp-python.zip" "$STAGE/mcp-python.zip"
cp "$ZIP_DIR/agent-nodejs.zip" "$STAGE/agent-nodejs.zip"
cp "$ZIP_DIR/agent-python.zip" "$STAGE/agent-python.zip"

cp "$ROOT/deploy/scripts/register-scaffold-bundles.js" "$STAGE/register.js"

POD="aura-register-scaffolds-$$"
kubectl -n "$NS" delete pod "$POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
kubectl -n "$NS" run "$POD" --restart=Never --image="$NODE_IMAGE" \
  --command -- sleep 600 >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$POD" --timeout=90s >/dev/null

kubectl -n "$NS" cp "$STAGE/register.js" "$POD:/tmp/register.js"
kubectl -n "$NS" cp "$STAGE/mcp-nodejs.zip" "$POD:/tmp/mcp-nodejs.zip"
kubectl -n "$NS" cp "$STAGE/mcp-nodejs.schema.json" "$POD:/tmp/mcp-nodejs.schema.json"
kubectl -n "$NS" cp "$STAGE/mcp-python.zip" "$POD:/tmp/mcp-python.zip"
kubectl -n "$NS" cp "$STAGE/agent-nodejs.zip" "$POD:/tmp/agent-nodejs.zip"
kubectl -n "$NS" cp "$STAGE/agent-python.zip" "$POD:/tmp/agent-python.zip"

echo "== 2 register via control-admin API =="
OUT=$(kubectl -n "$NS" exec "$POD" -- \
  env ADMIN_BASE="$ADMIN_BASE" BEARER="$BEARER" TENANT_ID="$TENANT_ID" \
      TENANT_NAME="$TENANT_NAME" BUNDLE_DIR=/tmp SCAFFOLD_VERSION="$SCAFFOLD_VERSION" \
  node /tmp/register.js)
printf '%s\n' "$OUT"
grep -q REGISTER_PASS <<<"$OUT" || fail "missing REGISTER_PASS"
ok "four scaffolds registered (or already active)"

echo
echo "register-scaffold-bundles: PASS"
