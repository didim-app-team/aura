#!/usr/bin/env bash
# Chat attachment content_ref upload contract + unit tests.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-attachments.md"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq '/v1/attachments' "$DOC" || fail "doc contract"
grep -Eq 'plaintext_upload_forbidden|content_ref.enc|enc' "$DOC" || fail "doc must require encrypted upload"
[[ -f "$ROOT/services/control/attachments.js" ]] || fail "missing attachments.js"
[[ -f "$ROOT/services/chat-ui/src/lib/attachments.ts" ]] || fail "missing chat-ui attachments"
[[ -f "$ROOT/services/chat-ui/src/components/DragOverlay.tsx" ]] || fail "missing DragOverlay"
[[ -f "$ROOT/services/transit/transit.js" ]] || fail "missing transit.js"
grep -Eq 'putRefObject' "$ROOT/services/object-store/get-object.js" \
  || fail "object-store must expose putRefObject"
grep -Eq "path === '/v1/attachments'" "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must mount POST /v1/attachments"
grep -Eq 'plaintext_upload_forbidden' "$ROOT/services/control/attachments.js" \
  || fail "old presign must be closed"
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
grep -Eq 'transit\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY transit.js"
grep -q 'aura-openbao' "$ROOT/deploy/k8s/agent-invoke/function.yaml" \
  || fail "agent-invoke Function must mount aura-openbao"
grep -q 'aura-openbao' "$ROOT/deploy/k8s/agent-invoke-py/function.yaml" \
  || fail "agent-invoke-py Function must mount aura-openbao"
grep -q '/secrets/default/aura-openbao' "$ROOT/services/transit/transit.js" \
  || fail "Node Transit must read Fission Secret files"
grep -q '/secrets/default/aura-openbao' "$ROOT/services/transit/transit.py" \
  || fail "Python Transit must read Fission Secret files"
grep -q 'PY=python3' "$ROOT/deploy/scripts/check-chat-attachments.sh" \
  || fail "chat-attachments check must fall back to python3 when CI has no .venv"
# POST /v1/attachments sends 5 MiB plaintext as base64 JSON through admin-ui nginx /v1/.
# nginx default client_max_body_size is 1m; that rejects files larger than ~750 KiB.
python3 - "$ROOT/services/admin-ui/nginx.conf" <<'PY' || fail "admin-ui nginx /v1/ must accept 5 MiB attachment JSON"
import re, sys
text = open(sys.argv[1]).read()
m = re.search(r"location /v1/ \{([^}]*)\}", text)
assert m, "missing location /v1/"
block = m.group(1)
sz = re.search(r"client_max_body_size\s+(\d+)([kKmMgG]?)\s*;", block)
assert sz, "location /v1/ needs client_max_body_size for 5 MiB base64 JSON"
n, unit = int(sz.group(1)), sz.group(2).lower()
mult = {"": 1, "k": 1024, "m": 1024 * 1024, "g": 1024 * 1024 * 1024}[unit]
plain = 5 * 1024 * 1024
need = ((plain + 2) // 3) * 4 + 1024  # base64 + JSON wrapper
assert n * mult >= need, f"/v1/ client_max_body_size {sz.group(0)} < {need} bytes"
PY
grep -q 'AURA_OPENBAO_ADDR' "$ROOT/deploy/k8s/control-admin/deployment.yaml" \
  || fail "control-admin Deployment must set AURA_OPENBAO_ADDR"
grep -q 'AURA_OPENBAO_TOKEN' "$ROOT/deploy/k8s/control-admin/deployment.yaml" \
  || fail "control-admin Deployment must set AURA_OPENBAO_TOKEN"
# Pin retags images only. OpenBao env lives on the control-admin manifest, so CD must apply it.
kustomize_line="$(grep -n 'kubectl apply -k .*deploy/k8s/control-admin' "$PIN" | sed -n 1p | cut -d: -f1)"
[[ -n "$kustomize_line" && -n "$pin_line" && "$kustomize_line" -lt "$pin_line" ]] \
  || fail "apply-ghcr-pin must apply control-admin kustomize before pinning images"
# kubectl set env after pin must not drop the OpenBao keys.
! grep -Eq 'set env deploy/aura-control-admin.*AURA_OPENBAO_(ADDR|TOKEN)-' "$PIN" \
  || fail "apply-ghcr-pin must keep control-admin AURA_OPENBAO_* after pin"
grep -q 'networkpolicy-openbao.yaml' "$ROOT/deploy/k8s/sandbox-egress/kustomization.yaml" \
  || fail "sandbox egress must include OpenBao Transit"
for s in apply-product.sh apply-ghcr-pin.sh; do
  awk '/ensure-openbao-function-secret\.sh/ { ready = 1 }
       /^[^#]*kubectl apply .*agent-invoke[a-z-]*\/function\.yaml/ && !ready { exit 1 }' \
    "$ROOT/deploy/scripts/$s" \
    || fail "$s must run ensure-openbao-function-secret.sh before agent-invoke Functions"
done
grep -Eq 'attachments:|input\.attachments' "$ROOT/services/chat-ui/src/lib/ag-ui-client.ts" \
  || fail "ag-ui-client must pass input.attachments"
grep -Eq 'DragOverlay|uploadAttachmentFiles|toInvokeAttachments' \
  "$ROOT/services/chat-ui/src/App.tsx" || fail "App must wire upload + DragOverlay"

(cd "$ROOT" && node services/object-store/get-object.selftest.js) || fail "get-object.selftest"
(cd "$ROOT" && node services/control/attachments.selftest.js) || fail "attachments.selftest"
(cd "$ROOT" && node services/transit/transit.selftest.js) || fail "transit.selftest"
# Local: repo .venv. CI: test-deps installs pytest on python3 and does not create .venv.
PY="$ROOT/.venv/bin/python"; [[ -x "$PY" ]] || PY=python3
(cd "$ROOT" && "$PY" -m pytest services/transit/test_transit.py -q) \
  || fail "transit pytest"
(cd "$ROOT" && node services/sandbox-egress/evaluate-egress.selftest.js) \
  || fail "evaluate-egress.selftest"
(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/attachments.test.ts --reporter=dot) \
  || fail "chat-ui attachments vitest"
ok "chat-attachments"
