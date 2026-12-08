#!/usr/bin/env bash
# STATE_SNAPSHOT panel + messageId bubble separation contract.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-state-snapshot.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq 'messageId|STATE_SNAPSHOT|concat' "$DOC" || fail "doc contract"

CLIENT="$ROOT/services/chat-ui/src/lib/ag-ui-client.ts"
grep -Eq 'STATE_SNAPSHOT' "$CLIENT" || fail "client must handle STATE_SNAPSHOT"
grep -Eq 'p\.messageId === messageId|messageId === messageId' "$CLIENT" \
  || fail "client must key text by messageId"
grep -Eq '!last\.messageId' "$CLIENT" || fail "legacy path must guard unscoped text only"

THREAD="$ROOT/services/chat-ui/src/components/MessageThread.tsx"
grep -Eq 'messageId' "$THREAD" || fail "MessageThread must use messageId for bubbles/feedback"

[[ -f "$ROOT/services/chat-ui/src/components/StatePanel.tsx" ]] || fail "missing StatePanel"
grep -Eq 'StatePanel|agentState' "$ROOT/services/chat-ui/src/App.tsx" \
  || fail "App must wire StatePanel"

(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/ag-ui-client.test.ts --reporter=dot) \
  || fail "ag-ui-client vitest"
ok "chat-state-snapshot"
