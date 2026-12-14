#!/usr/bin/env bash
# ACL DDL + control acl/acl_gate + Node acl-enforce tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-identity-acl.md"
SQL="$ROOT/deploy/sql/control_acl.sql"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'visibility|MCP grant|tenant|global|private|group' "$DOC" || fail "doc ACL rules"
grep -Eq 'AURA_PLATFORM_TENANT_ID|platform' "$DOC" || fail "doc must name platform catalog"
grep -Eq 'AURA_ACL_ENFORCE' "$DOC" || fail "doc must name AURA_ACL_ENFORCE"
grep -Eq 'acl_denied' "$DOC" || fail "doc must name acl_denied"
grep -Eq 'control_groups|control_source_acl' "$SQL" || fail "sql must define groups/acl"
grep -Eq "visibility IN \\('public', 'group', 'private', 'tenant', 'global'\\)" "$SQL" \
  || fail "sql must allow tenant/global visibility"
grep -Eq '00000000-0000-4000-a000-000000000001' "$SQL" || fail "sql must seed platform tenant"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "sql must FORCE RLS"
grep -Eq 'platform_tenant_id_from_env|Visibility::Global|is_global_catalog' \
  "$ROOT/services/control/src/acl.rs" || fail "acl.rs platform helpers"
grep -Eq 'platform_catalog_eligible|platform_tenant_id_from_env' \
  "$ROOT/services/control/src/pooler_select.rs" || fail "resolve must platform-fallback"
grep -Eq 'isPlatformCatalogRow|platformTenantIdFromEnv|catalog' \
  "$ROOT/services/control/admin-http.js" || fail "list must merge platform catalog"
[[ -f "$ROOT/services/control/src/acl.rs" ]] || fail "missing acl.rs"
[[ -f "$ROOT/services/control/src/acl_gate.rs" ]] || fail "missing acl_gate.rs"
grep -Eq 'agent_allowed|mcp_tool_allowed|enforce_from_env' "$ROOT/services/control/src/acl.rs" \
  || fail "acl API"
grep -Eq 'gate_source_access|acl_denied' "$ROOT/services/control/src/acl_gate.rs" \
  || fail "acl_gate API"
grep -Eq 'enforce_from_env|gate_source_access' "$ROOT/services/control/src/sqlx_pooler.rs" \
  || fail "sqlx resolve must gate ACL"
grep -Eq 'filterSourcesForPrincipal|acl-enforce' "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must filter sources"
grep -Eq 'acl_denied' "$ROOT/services/mcp-invoke/nodejs/handler.js" \
  || fail "mcp-invoke must surface acl_denied"

(cd "$ROOT" && cargo test -p aura-control --lib acl --quiet) || fail "control acl tests"
(cd "$ROOT" && cargo test -p aura-control --lib acl_gate --quiet) || fail "control acl_gate tests"
node "$ROOT/services/control/acl-enforce.selftest.js" || fail "acl-enforce selftest"
ok "chat-identity-acl"
