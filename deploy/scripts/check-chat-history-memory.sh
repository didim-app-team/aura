#!/usr/bin/env bash
# memory chat_history catalog contract + unit tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-history-memory.md"
SQL="$ROOT/deploy/sql/memory_chat_sessions.sql"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'memory_chat_sessions|요약|checkpoints' "$DOC" || fail "doc role split"
grep -Eq 'CREATE TABLE.*memory_chat_sessions|memory_chat_sessions' "$SQL" || fail "sql table"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "sql RLS"
[[ -f "$ROOT/services/memory/src/chat_history.rs" ]] || fail "missing chat_history.rs"
[[ -f "$ROOT/services/chat-ui/src/lib/chat-history.ts" ]] || fail "missing chat-ui client"

(cd "$ROOT" && cargo test -p aura-memory --lib chat_history --quiet) || fail "memory chat_history tests"
ok "chat-history-memory"
