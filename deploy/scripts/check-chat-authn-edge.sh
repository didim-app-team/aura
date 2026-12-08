#!/usr/bin/env bash
# AuthN edge contract + aura-principal tests (no IdP client in gateway).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-authn-edge.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq 'verify_principal' "$DOC" || fail "doc must name verify_principal"
grep -Eq 'IdP|OIDC|엣지' "$DOC" || fail "doc must describe edge AuthN"
grep -Eq 'AURA_AUTHN_BYPASS' "$DOC" || fail "doc must document lab bypass"

[[ -f "$ROOT/crates/aura-principal/src/lib.rs" ]] || fail "missing aura-principal"
grep -Eq 'verify_principal' "$ROOT/crates/aura-principal/src/lib.rs" || fail "crate must export verify_principal"

# Gateway must consume principal — not embed OIDC client SDKs
if grep -RInE 'openidconnect|oauth2::|openid::' "$ROOT/services/gateway/src" 2>/dev/null | head -1 | grep -q .; then
  fail "gateway must not contain OIDC/oauth2 client crates usage"
fi
grep -Eq 'aura_principal|resolve_http_principal' "$ROOT/services/gateway/src/main.rs" \
  || fail "gateway must call aura-principal"

(cd "$ROOT" && cargo test -p aura-principal --quiet) || fail "aura-principal tests"
ok "chat-authn-edge"
