#!/usr/bin/env bash
# Opt-in: deploy in-cluster cloudflared → aura-admin-ui (Cloudflare Tunnel).
# Not part of apply-product.sh. Docs: deploy/docs/cloudflare-tunnel-admin-ui.md
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
SECRET_NAME="aura-cloudflared-tunnel"
K8S="$ROOT/deploy/k8s/cloudflared"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

command -v kubectl >/dev/null || fail "kubectl required"
[[ -d "$K8S" ]] || fail "missing $K8S"

# A restored database stays closed until its erasures ran again.
bash "$ROOT/deploy/scripts/restore-gate.sh"

if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
  echo "== upsert Secret $SECRET_NAME =="
  kubectl -n "$NS" create secret generic "$SECRET_NAME" \
    --from-literal=token="$CLOUDFLARE_TUNNEL_TOKEN" \
    --dry-run=client -o yaml | kubectl apply -f -
  ok "secret applied from CLOUDFLARE_TUNNEL_TOKEN"
elif kubectl -n "$NS" get secret "$SECRET_NAME" >/dev/null 2>&1; then
  ok "reusing existing Secret $SECRET_NAME"
else
  fail "set CLOUDFLARE_TUNNEL_TOKEN or create Secret $SECRET_NAME (key=token)"
fi

echo "== apply cloudflared =="
kubectl apply -k "$K8S"
kubectl -n "$NS" rollout status "deploy/aura-cloudflared" --timeout=120s
ok "aura-cloudflared Ready"

echo
echo "apply-cloudflared: PASS"
echo "  next: Dashboard → Tunnel Routes → Published application"
echo "  service: http://aura-admin-ui.aura.svc.cluster.local:8080"
echo "  then: https://<hostname>/healthz  · /chat/  · Access (recommended)"
echo "  doc: deploy/docs/cloudflare-tunnel-admin-ui.md"
