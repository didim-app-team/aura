#!/usr/bin/env bash
# Admin ACL CRUD contract + unit tests + UI wiring.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/admin-acl-crud.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq '/v1/principals|/v1/groups|grants' "$DOC" || fail "doc contract"
grep -Eq 'global_platform_only|tenant\|global|AURA_PLATFORM_TENANT_ID' "$DOC" \
  || fail "doc must cover platform global ACL"
grep -Eq 'global_platform_only|normalizeVisibility|platformTenantIdFromEnv' \
  "$ROOT/services/control/acl-admin.js" || fail "acl-admin platform guards"
grep -Eq 'global \(플랫폼|tenant \(테넌트' \
  "$ROOT/services/admin-ui/src/features/acl/acl-page.tsx" \
  || fail "ACL UI must expose tenant/global"
[[ -f "$ROOT/services/control/acl-admin.js" ]] || fail "missing acl-admin.js"
[[ -f "$ROOT/services/admin-ui/src/features/acl/acl-page.tsx" ]] || fail "missing ACL page"
grep -Eq 'acl-admin\.js|listPrincipals|putSourceAcl|/v1/principals|/v1/groups' \
  "$ROOT/services/control/admin-http.js" || fail "admin-http must mount acl-admin"
grep -Eq 'acl-admin\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY acl-admin.js"
grep -Eq 'AclPage|/acl' "$ROOT/services/admin-ui/src/app/routes.tsx" \
  || fail "routes must include ACL"
grep -Eq "to: '/acl'|ACL" "$ROOT/services/admin-ui/src/app/shell.tsx" \
  || fail "shell nav must include ACL"
grep -Eq '/auth/users|Set password' \
  "$ROOT/services/admin-ui/src/features/acl/acl-page.tsx" \
  || fail "ACL page must Set password via PUT /auth/users"
grep -Eq '/auth/users|비밀번호 초기화|Set password' "$DOC" \
  || fail "admin-acl-crud.md must document local password init"

(cd "$ROOT" && node services/control/acl-admin.selftest.js) || fail "acl-admin.selftest"
(cd "$ROOT/services/admin-ui" && npx tsc --noEmit) || fail "admin-ui tsc"
ok "admin-acl-crud"
