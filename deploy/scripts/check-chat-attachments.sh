#!/usr/bin/env bash
# Chat attachment content_ref upload contract + unit tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-attachments.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq '/v1/attachments/presign|content_ref|refs/' "$DOC" || fail "doc contract"
[[ -f "$ROOT/services/control/attachments.js" ]] || fail "missing attachments.js"
[[ -f "$ROOT/services/chat-ui/src/lib/attachments.ts" ]] || fail "missing chat-ui attachments"
[[ -f "$ROOT/services/chat-ui/src/components/DragOverlay.tsx" ]] || fail "missing DragOverlay"
grep -Eq 'presignPutRef' "$ROOT/services/object-store/get-object.js" \
  || fail "object-store must exposepresignPutRef"
grep -Eq '/v1/attachments/presign|presignAttachment' "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must mount attachmentspresign"
grep -Eq 'CREATE TABLE IF NOT EXISTS control_attachments' "$ROOT/deploy/sql/control_attachments.sql" \
  || fail "missing control_attachments DDL"
grep -q 'control_attachments.sql' "$ROOT/deploy/scripts/apply-admin-ui.sh" \
  || fail "apply-admin-ui must ensure control_attachments"
grep -Eq 'attachments\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY attachments.js"
grep -Eq 'attachments:|input\.attachments' "$ROOT/services/chat-ui/src/lib/ag-ui-client.ts" \
  || fail "ag-ui-client must pass input.attachments"
grep -Eq 'DragOverlay|uploadAttachmentFiles|toInvokeAttachments' \
  "$ROOT/services/chat-ui/src/App.tsx" || fail "App must wire upload + DragOverlay"

(cd "$ROOT" && node services/object-store/get-object.selftest.js) || fail "get-object.selftest"
(cd "$ROOT" && node services/control/attachments.selftest.js) || fail "attachments.selftest"
(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/attachments.test.ts --reporter=dot) \
  || fail "chat-ui attachments vitest"
ok "chat-attachments"
