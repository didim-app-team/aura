#!/usr/bin/env bash
# OIDC edge: oauth2-proxy + aura-auth exchange (no OIDC SDK in GW/auth).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-authn-edge.md"
grep -Eq 'oauth2-proxy|/auth/oidc/exchange|X-Aura-Oidc-Gate' "$DOC" \
  || fail "doc must describe oidc exchange + oauth2-proxy"

[[ -f "$ROOT/deploy/k8s/oauth2-proxy/deployment.yaml" ]] || fail "missing oauth2-proxy deploy"
[[ -f "$ROOT/deploy/k8s/oauth2-proxy/service.yaml" ]] || fail "missing oauth2-proxy service"
grep -Eq 'aura-oauth2-proxy|oauth2-proxy' "$ROOT/deploy/k8s/oauth2-proxy/deployment.yaml" \
  || fail "oauth2-proxy image/name"

grep -Eq 'location /oauth2/' "$ROOT/services/admin-ui/nginx.conf" \
  || fail "nginx must proxy /oauth2/"
grep -Eq 'X-Aura-Oidc-Gate|oidc/exchange' "$ROOT/services/admin-ui/nginx.conf" \
  "$ROOT/services/auth/src/main.rs" || fail "gate/exchange wiring"

grep -Eq 'oidc_exchange|OidcExchangeRequest|/auth/oidc/exchange|/auth/mode' \
  "$ROOT/services/auth/src/lib.rs" "$ROOT/services/auth/src/main.rs" \
  || fail "aura-auth must expose oidc exchange + mode"

# Still no OIDC client crates in GW or aura-auth
if grep -RInE 'openidconnect|openid::' "$ROOT/services/gateway/src" "$ROOT/services/auth/src" 2>/dev/null \
  | head -1 | grep -q .; then
  fail "gateway/aura-auth must not embed OIDC client crates"
fi
if grep -RInE 'use oauth2::' "$ROOT/services/gateway/src" "$ROOT/services/auth/src" 2>/dev/null \
  | head -1 | grep -q .; then
  fail "gateway/aura-auth must not use oauth2 client crate"
fi

(cd "$ROOT" && cargo test -p aura-auth --quiet) || fail "aura-auth tests"
ok "chat-authn-oidc"
