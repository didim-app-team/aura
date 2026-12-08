#!/usr/bin/env bash
# ACL DDL + control acl module tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-identity-acl.md"
SQL="$ROOT/deploy/sql/control_acl.sql"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'visibility|MCP grant|public|group|private' "$DOC" || fail "doc ACL rules"
grep -Eq 'control_groups|control_source_acl' "$SQL" || fail "sql must define groups/acl"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "sql must FORCE RLS"
[[ -f "$ROOT/services/control/src/acl.rs" ]] || fail "missing acl.rs"
grep -Eq 'agent_allowed|mcp_tool_allowed' "$ROOT/services/control/src/acl.rs" || fail "acl API"

(cd "$ROOT" && cargo test -p aura-control --lib acl --quiet) || fail "control acl tests"
ok "chat-identity-acl"
