#!/usr/bin/env bash
# Chat self-service contract + unit tests + UI wiring.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-self-service.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq '/v1/me|visibility|retire' "$DOC" || fail "doc contract"
[[ -f "$ROOT/services/control/self-service.js" ]] || fail "missing self-service.js"
[[ -f "$ROOT/services/chat-ui/src/lib/self-service.ts" ]] || fail "missing chat-ui self-service"
grep -Eq 'self-service\.js|/v1/me|setSourceVisibility|assertOwnerOrSkip|summarizeSourceForList' \
  "$ROOT/services/control/admin-http.js" || fail "admin-http must mount self-service"
grep -Eq 'self-service\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY self-service.js"
grep -Eq 'fetchMe|listMyGroups|logoutChat|setAgentVisibility|retireOwnedAgent' \
  "$ROOT/services/chat-ui/src/App.tsx" || fail "App must wire self-service"
grep -Eq 'onLogout|displayName|onRenameDisplayName' \
  "$ROOT/services/chat-ui/src/components/shell/AppHeader.tsx" \
  || fail "AppHeader must expose user menu"
grep -Eq 'onSetVisibility|onRetire|ownerPrincipalId' \
  "$ROOT/services/chat-ui/src/components/Gallery.tsx" \
  || fail "Gallery must expose owner visibility/retire"

(cd "$ROOT" && node services/control/self-service.selftest.js) || fail "self-service.selftest"
(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/self-service.test.ts src/lib/my-inputs.test.ts --reporter=dot) \
  || fail "chat-ui self-service vitest"
ok "chat-self-service"
