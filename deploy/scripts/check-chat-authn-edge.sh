#!/usr/bin/env bash
# AuthN edge contract + aura-principal + aura-auth (local bcrypt) tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-authn-edge.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq 'verify_principal' "$DOC" || fail "doc must name verify_principal"
grep -Eq 'IdP|OIDC|엣지' "$DOC" || fail "doc must describe edge AuthN"
grep -Eq 'AURA_AUTHN_BYPASS' "$DOC" || fail "doc must document lab bypass"
grep -Eq 'local' "$DOC" || fail "doc must name local mode"
grep -Eq 'bcrypt' "$DOC" || fail "doc must name bcrypt"
grep -Eq 'local_auth_credentials|control_local_auth' "$DOC" || fail "doc must name local_auth DDL"
grep -Eq 'aura-auth' "$DOC" || fail "doc must name aura-auth"

SQL="$ROOT/deploy/sql/control_local_auth.sql"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'local_auth_credentials' "$SQL" || fail "DDL must create local_auth_credentials"
grep -Eq 'password_hash' "$SQL" || fail "DDL must have password_hash"
grep -Eq 'ROW LEVEL SECURITY' "$SQL" || fail "DDL must enable RLS"

[[ -f "$ROOT/crates/aura-principal/src/lib.rs" ]] || fail "missing aura-principal"
grep -Eq 'verify_principal' "$ROOT/crates/aura-principal/src/lib.rs" || fail "crate must export verify_principal"

[[ -f "$ROOT/services/auth/src/lib.rs" ]] || fail "missing aura-auth"
grep -Eq 'bcrypt|hash_password' "$ROOT/services/auth/src/lib.rs" || fail "aura-auth must use bcrypt"
grep -Eq 'mint_hmac_token' "$ROOT/services/auth/src/lib.rs" || fail "aura-auth must mint HMAC token"

# Gateway must consume principal — not embed OIDC client SDKs
if grep -RInE 'openidconnect|oauth2::|openid::' "$ROOT/services/gateway/src" 2>/dev/null | head -1 | grep -q .; then
  fail "gateway must not contain OIDC/oauth2 client crates usage"
fi
grep -Eq 'verify_principal' "$ROOT/services/gateway/src/authn.rs" \
  || fail "gateway must call aura-principal"

# aura-auth must not embed OIDC client crates (oauth2-proxy is the IdP client)
if grep -RInE 'openidconnect|openid::|use oauth2::' "$ROOT/services/auth/src" 2>/dev/null | head -1 | grep -q .; then
  fail "aura-auth must not contain OIDC client crates — use oauth2-proxy + exchange"
fi

grep -Eq 'location /auth/' "$ROOT/services/admin-ui/nginx.conf" \
  || fail "nginx must proxy /auth/ to aura-auth"
grep -Eq 'oidc_exchange|/auth/oidc/exchange' "$ROOT/services/auth/src/lib.rs" \
  || fail "aura-auth must support oidc exchange helpers"
grep -Eq '/auth/password|change_password' "$ROOT/services/auth/src/lib.rs" \
  "$ROOT/services/auth/src/main.rs" \
  || fail "aura-auth must support POST /auth/password"
grep -Eq '/auth/password' "$DOC" || fail "doc must name /auth/password"
grep -Eq 'display_name|tenant_meta' "$DOC" \
  || fail "doc must describe tenant name resolve via tenant_meta"
grep -Eq 'resolve_tenant_ref|looks_like_uuid' "$ROOT/services/auth/src/lib.rs" \
  || fail "aura-auth must resolve tenant name/UUID"

# control-admin accepts ops bearer OR HMAC user JWT (chat paths)
# Login, control-admin and the Gateway must share one key, or a login works in only some of them.
for d in auth control-admin gateway; do
  grep -A4 'name: AURA_HMAC_SECRET' "$ROOT/deploy/k8s/$d/deployment.yaml" | xargs \
    | grep -q 'valueFrom: secretKeyRef: name: aura-hmac key: AURA_HMAC_SECRET' \
    || fail "$d must read AURA_HMAC_SECRET from Secret aura-hmac"
done
if grep -rn 'aura-dev-hmac' "$ROOT/deploy/k8s"; then fail "the public key must not be deployed"; fi
# A pod whose Secret is missing does not start.
for f in $(grep -lE '^[^#]*(kubectl apply -k .*k8s/(auth|control-admin|gateway|\$name)"|pin workloads)' "$ROOT"/deploy/scripts/apply-*.sh); do
  awk '/^[^#]*ensure-hmac-secret\.sh/ { ready = 1 }
       /^[^#]*(kubectl apply -k .*k8s\/(auth|control-admin|gateway|\$name)"|pin workloads)/ && !ready { exit 1 }' "$f" \
    || fail "$f must run ensure-hmac-secret.sh first"
done
grep -q AURA_AUTHN_BYPASS "$ROOT/deploy/k8s/gateway/deployment.yaml" && fail "the product manifest must not turn on the bypass"
grep -Eq 'verifyHmacPrincipal|principal-hmac' "$ROOT/services/control/admin-entrypoint.js" \
  || fail "control-admin entry must verify HMAC JWT"
grep -Eq 'principal-hmac' "$ROOT/services/control/Dockerfile" \
  || fail "control-admin Dockerfile must COPY principal-hmac.js"
grep -Eq 'dual auth|HMAC user JWT|AURA_HMAC_SECRET' "$DOC" \
  || fail "doc must describe control-admin dual auth"

(cd "$ROOT" && cargo test -p aura-principal --quiet) || fail "aura-principal tests"
(cd "$ROOT" && cargo test -p aura-gateway --quiet authn) || fail "gateway authn tests"
(cd "$ROOT" && cargo test -p aura-auth --quiet) || fail "aura-auth tests"
node "$ROOT/services/control/principal-hmac.selftest.js" || fail "principal-hmac selftest"
ok "chat-authn-edge"
