#!/usr/bin/env bash
# Gate: source_meta.ephemeral DDL + admin-http publish/gc + docs.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

grep -Eq 'ephemeral' "$ROOT/deploy/sql/control_meta.sql" || fail "DDL missing ephemeral"
grep -Eq 'ephemeral' "$ROOT/ARCHITECTURE.md" || fail "ARCHITECTURE must document ephemeral"
grep -Eq 'publish|/ephemeral/gc' "$ROOT/services/control/admin-http.js" || fail "admin-http publish/gc"
grep -Eq 'source-ephemeral|ephemeral' "$ROOT/deploy/docs/chat-ui.md" || fail "chat-ui.md ephemeral"
[[ -f "$ROOT/deploy/docs/source-ephemeral.md" ]] || fail "missing source-ephemeral.md"
[[ -d "$ROOT/deploy/k8s/control-ephemeral-gc" ]] || fail "missing control-ephemeral-gc k8s"

node "$ROOT/services/control/admin-http.selftest.js" || fail "admin-http.selftest"
ok "ephemeral selftest"
if [[ -n "${AURA_TEST_PG:-}" ]]; then
  node "$ROOT/services/control/context-postgres.selftest.cjs"
fi
echo "check-source-ephemeral: PASS"
