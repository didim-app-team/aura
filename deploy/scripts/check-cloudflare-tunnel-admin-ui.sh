#!/usr/bin/env bash
# Gate: Cloudflare Tunnel in-cluster → aura-admin-ui (docs + manifests).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/cloudflare-tunnel-admin-ui.md"
K8S="$ROOT/deploy/k8s/cloudflared"
DEP="$K8S/deployment.yaml"
KUST="$K8S/kustomization.yaml"
SECRET_EX="$K8S/secret.example.yaml"
APPLY="$ROOT/deploy/scripts/apply-cloudflared.sh"
AGENTS="$ROOT/AGENTS.md"
ADMIN_DOC="$ROOT/deploy/docs/admin-ui.md"
CHAT_DOC="$ROOT/deploy/docs/chat-ui.md"
PINS="$ROOT/deploy/docs/infra-version-pins.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DEP" ]] || fail "missing $DEP"
[[ -f "$KUST" ]] || fail "missing $KUST"
[[ -f "$SECRET_EX" ]] || fail "missing $SECRET_EX"
[[ -f "$APPLY" ]] || fail "missing $APPLY"
[[ -x "$APPLY" ]] || fail "apply-cloudflared.sh must be executable"

grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eq 'aura-admin-ui\.aura\.svc\.cluster\.local:8080' "$DOC" \
  || fail "doc must lock ClusterIP origin URL"
grep -Eq 'apply-product\.sh' "$DOC" || fail "doc must state apply-product exclusion"
grep -Eq 'Access' "$DOC" || fail "doc must mention Access"
grep -Eq 'AURA_AUTHN_BYPASS' "$DOC" || fail "doc must warn bypass off"
grep -Eq 'cloudflare/cloudflared:2026\.12\.0' "$DOC" || fail "doc must pin cloudflared image"
grep -Eq 'cloudflare-tunnel-admin-ui' "$AGENTS" || fail "AGENTS must list cloudflare-tunnel-admin-ui"
grep -Eq 'cloudflared' "$AGENTS" || fail "AGENTS must list deploy/k8s/cloudflared"
grep -Eq 'cloudflare-tunnel-admin-ui' "$ADMIN_DOC" || fail "admin-ui.md must link tunnel doc"
grep -Eq 'cloudflare-tunnel-admin-ui' "$CHAT_DOC" || fail "chat-ui.md must link tunnel doc"
grep -Eq 'cloudflared.*2026\.12\.0|2026\.12\.0.*cloudflared' "$PINS" \
  || fail "infra-version-pins must list cloudflared 2026.12.0"

grep -Eq 'name: aura-cloudflared' "$DEP" || fail "deployment must name aura-cloudflared"
grep -Eq 'image: cloudflare/cloudflared:2026\.12\.0' "$DEP" \
  || fail "deployment must pin cloudflare/cloudflared:2026.12.0"
grep -Eqe '--no-autoupdate' "$DEP" || fail "deployment must pass --no-autoupdate"
grep -Eq 'aura-cloudflared-tunnel' "$DEP" || fail "deployment must ref Secret aura-cloudflared-tunnel"
grep -Eq 'path: /ready' "$DEP" || fail "deployment must probe /ready"
grep -Eq 'deployment.yaml' "$KUST" || fail "kustomization must include deployment"
if grep -Eq 'secret\.example\.yaml' "$KUST"; then
  fail "kustomization must not apply secret.example.yaml"
fi
grep -Eq 'REPLACE_ME_CLOUDFLARE_TUNNEL_TOKEN' "$SECRET_EX" \
  || fail "secret.example must use REPLACE_ME placeholder"
grep -Eq 'CLOUDFLARE_TUNNEL_TOKEN' "$APPLY" || fail "apply script must accept CLOUDFLARE_TUNNEL_TOKEN"
grep -Eq 'aura-admin-ui\.aura\.svc\.cluster\.local:8080' "$APPLY" \
  || fail "apply script must print origin service URL"

# apply-product must stay free of cloudflared (opt-in only)
PRODUCT="$ROOT/deploy/scripts/apply-product.sh"
if grep -Eq 'cloudflared|CLOUDFLARE_TUNNEL' "$PRODUCT"; then
  fail "apply-product.sh must not include cloudflared (opt-in only)"
fi

ok "doc + manifests + AGENTS + pins"
echo "check-cloudflare-tunnel-admin-ui: PASS"
