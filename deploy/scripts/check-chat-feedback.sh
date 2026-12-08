#!/usr/bin/env bash
# control_chat_feedback SoR contract + unit tests + UI wiring.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-feedback.md"
SQL="$ROOT/deploy/sql/control_chat_feedback.sql"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'control_chat_feedback|/v1/feedback' "$DOC" || fail "doc contract"
grep -Eq 'CREATE TABLE IF NOT EXISTS control_chat_feedback' "$SQL" || fail "sql table"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "sql RLS"
[[ -f "$ROOT/services/control/feedback.js" ]] || fail "missing feedback.js"
[[ -f "$ROOT/services/chat-ui/src/lib/feedback.ts" ]] || fail "missing chat-ui feedback"
grep -Eq '/v1/feedback|upsertFeedback|listFeedback' "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must mount feedback"
grep -Eq 'feedback\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY feedback.js"
grep -Eq 'toggleFeedback|listFeedback|feedbackByMessage' "$ROOT/services/chat-ui/src/App.tsx" \
  || fail "App must wire feedback SoR"
grep -Eq 'onFeedback|feedbackByMessage' "$ROOT/services/chat-ui/src/components/MessageThread.tsx" \
  || fail "MessageThread must expose feedback"

(cd "$ROOT" && node services/control/feedback.selftest.js) || fail "feedback.selftest"
(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/feedback.test.ts --reporter=dot) \
  || fail "chat-ui feedback vitest"
ok "chat-feedback"
