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
  || fail "object-store must expose presignPutRef"
grep -Eq '/v1/attachments/presign|presignAttachment' "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must mount attachments presign"
grep -Eq 'CREATE TABLE IF NOT EXISTS control_attachments' "$ROOT/deploy/sql/control_attachments.sql" \
  || fail "missing control_attachments DDL"
# The table must exist before a control-admin image that writes it, on every apply path.
grep -q 'control_attachments.sql' "$ROOT/deploy/scripts/apply-control-ddl.sh" \
  || fail "apply-control-ddl must ensure control_attachments"
grep -q 'apply-control-ddl.sh' "$ROOT/deploy/scripts/apply-admin-ui.sh" \
  || fail "apply-admin-ui must run apply-control-ddl"
PIN="$ROOT/deploy/scripts/apply-ghcr-pin.sh"
ddl_line="$(grep -n 'bash .*apply-control-ddl.sh' "$PIN" | sed -n 1p | cut -d: -f1)"
pin_line="$(grep -n 'set image' "$PIN" | sed -n 1p | cut -d: -f1)"
[[ -n "$ddl_line" && -n "$pin_line" && "$ddl_line" -lt "$pin_line" ]] \
  || fail "apply-ghcr-pin must apply control DDL before pinning images"
grep -Eq 'attachments\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY attachments.js"
grep -Eq 'attachments:|input\.attachments' "$ROOT/services/chat-ui/src/lib/ag-ui-client.ts" \
  || fail "ag-ui-client must pass input.attachments"
grep -Eq 'DragOverlay|uploadAttachmentFiles|toInvokeAttachments' \
  "$ROOT/services/chat-ui/src/App.tsx" || fail "App must wire upload + DragOverlay"


# OpenBao Transit path must be gone; attachments are presign PUT again.
[[ ! -e "$ROOT/services/transit" ]] || fail "services/transit must be removed"
[[ ! -e "$ROOT/crates/aura-transit" ]] || fail "crates/aura-transit must be removed"
! grep -Eq 'transit\.js|services/transit' "$ROOT/services/control/Dockerfile" \
  || fail "control-admin image must not ship Transit"
! grep -q 'aura-openbao' "$ROOT/deploy/k8s/agent-invoke/function.yaml" \
  || fail "agent-invoke Function must not mount aura-openbao"
! grep -q 'aura-openbao' "$ROOT/deploy/k8s/agent-invoke-py/function.yaml" \
  || fail "agent-invoke-py Function must not mount aura-openbao"
! grep -q 'AURA_OPENBAO_' "$ROOT/deploy/k8s/control-admin/deployment.yaml" \
  || fail "control-admin must not set AURA_OPENBAO_*"
! grep -q 'networkpolicy-openbao.yaml' "$ROOT/deploy/k8s/sandbox-egress/kustomization.yaml" \
  || fail "sandbox egress must not include OpenBao Transit"
! grep -q 'ensure-openbao-function-secret.sh' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" \
  || fail "apply-ghcr-pin must not ensure OpenBao Function secret"
! grep -q 'ensure-openbao-function-secret.sh' "$ROOT/deploy/scripts/apply-product.sh" \
  || fail "apply-product must not ensure OpenBao Function secret"
! grep -q 'client_max_body_size 8m' "$ROOT/services/admin-ui/nginx.conf" \
  || fail "nginx /v1/ 8m was only for base64 JSON attachments"
[[ ! -f "$ROOT/deploy/k8s/sandbox-egress/networkpolicy-openbao.yaml" ]] \
  || fail "networkpolicy-openbao.yaml must be removed"
[[ ! -f "$ROOT/deploy/scripts/ensure-openbao-function-secret.sh" ]] \
  || fail "ensure-openbao-function-secret.sh must be removed"
(cd "$ROOT" && node services/object-store/get-object.selftest.js) || fail "get-object.selftest"
(cd "$ROOT" && node services/control/attachments.selftest.js) || fail "attachments.selftest"
(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/attachments.test.ts --reporter=dot) \
  || fail "chat-ui attachments vitest"
ok "chat-attachments"
