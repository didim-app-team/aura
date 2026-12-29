#!/usr/bin/env bash
# memory chat_history catalog contract + unit tests + HTTP/proxy wiring.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-history-memory.md"
SQL="$ROOT/deploy/sql/memory_chat_sessions.sql"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'memory_chat_sessions|요약|checkpoints' "$DOC" || fail "doc role split"
grep -Eq '/v1/chat/sessions' "$DOC" || fail "doc must name HTTP paths"
grep -Eq 'ephemeral' "$DOC" || fail "doc must say builder-test ephemeral turns skip History/capture"
grep -Eq 'CREATE TABLE.*memory_chat_sessions|memory_chat_sessions' "$SQL" || fail "sql table"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "sql RLS"
MSG_SQL="$ROOT/deploy/sql/memory_chat_messages.sql"
[[ -f "$MSG_SQL" ]] || fail "missing $MSG_SQL"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$MSG_SQL" || fail "messages sql RLS"
grep -Eq 'memory_chat_messages\.sql' "$ROOT/deploy/scripts/apply-memory-ddl.sh" || fail "apply-memory-ddl must ensure memory_chat_messages"
grep -Eq 'insert_chat_messages_pg' "$ROOT/services/memory/src/persist.rs" || fail "persist must store chat messages"
[[ -f "$ROOT/services/memory/src/chat_history.rs" ]] || fail "missing chat_history.rs"
[[ -f "$ROOT/services/memory/src/chat_http.rs" ]] || fail "missing chat_http.rs"
[[ -f "$ROOT/services/chat-ui/src/lib/chat-history.ts" ]] || fail "missing chat-ui client"
[[ -f "$ROOT/services/control/chat-history-proxy.js" ]] || fail "missing chat-history-proxy"
grep -Eq 'UPSERT_CHAT_SESSION_SQL|upsert_chat_session_pg' "$ROOT/services/memory/src/chat_history.rs" \
  || fail "chat_history must expose PG upsert"
grep -Eq 'upsert_chat_session_pg' "$ROOT/services/memory/src/persist.rs" \
  || fail "persist must upsert chat sessions"
grep -Eq 'chat_routes|/v1/chat/sessions' "$ROOT/services/memory/src/bin/aura-memory-recall.rs" \
  || fail "memory-recall must mount chat routes"
grep -Eq 'chat-history-proxy|proxyChatHistory|/v1/chat/sessions' "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must proxy chat history"

(cd "$ROOT" && cargo test -p aura-memory --lib chat_history --quiet) || fail "memory chat_history tests"
ok "chat-history-memory"
