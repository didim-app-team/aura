#!/usr/bin/env bash
# Attachments unit gates + optional live encrypted upload (needs Transit env on control-admin).
# Usage:
#   bash deploy/scripts/smoke-chat-attachments.sh
#   AURA_CHAT_ATTACHMENTS_SMOKE_LIVE=1 bash deploy/scripts/smoke-chat-attachments.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NS="${AURA_NS:-aura}"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

bash "$ROOT/deploy/scripts/check-chat-attachments.sh"

if [[ "${AURA_CHAT_ATTACHMENTS_SMOKE_LIVE:-0}" != "1" ]]; then
  ok "smoke-chat-attachments (unit only; set AURA_CHAT_ATTACHMENTS_SMOKE_LIVE=1 for cluster)"
  exit 0
fi

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need curl
need docker
need python3

echo "== build/deploy control-admin:local =="
docker build -f "$ROOT/services/control/Dockerfile" -t aura/control-admin:local "$ROOT"
kubectl -n "$NS" set image deploy/aura-control-admin control-admin=aura/control-admin:local
kubectl -n "$NS" rollout restart deploy/aura-control-admin
kubectl -n "$NS" rollout status deploy/aura-control-admin --timeout=180s
ok "control-admin"

TENANT="11111111-1111-4111-8111-111111111111"
TOKEN="${AURA_ADMIN_BEARER:-}"
if [[ -z "$TOKEN" ]]; then
  TOKEN="$(kubectl -n "$NS" get deploy aura-control-admin -o jsonpath='{range .spec.template.spec.containers[0].env[*]}{.name}{"="}{.value}{"\n"}{end}' \
    | awk -F= '$1=="AURA_ADMIN_BEARER" && !n++ {print $2}')"
fi
TOKEN="${TOKEN:-ops-dev-token}"

PF_LOG="$(mktemp)"
kubectl -n "$NS" port-forward svc/aura-control-admin 18084:8080 >"$PF_LOG" 2>&1 &
PF_PID=$!
cleanup() { kill "$PF_PID" 2>/dev/null || true; }
trap cleanup EXIT
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:18084/healthz >/dev/null; then break; fi
  sleep 0.5
  [[ "$i" -eq 30 ]] && fail "control-admin healthz timeout"
done

H=(-H "authorization: Bearer $TOKEN" -H "x-aura-tenant-id: $TENANT" -H "x-aura-principal-id: attach-user" -H "content-type: application/json")
GONE="$(curl -sS -o /tmp/aura-attach-presign.json -w '%{http_code}' -X POST \
  "http://127.0.0.1:18084/v1/attachments/presign" "${H[@]}" \
  -d '{"name":"note.txt","content_type":"text/plain","size_bytes":5}')"
[[ "$GONE" == "410" ]] || fail "expected plaintext_upload_forbidden 410 got $GONE"
grep -q 'plaintext_upload_forbidden' /tmp/aura-attach-presign.json \
  || fail "presign must close plaintext upload"
ok "presign closed"

BODY="$(python3 -c 'import base64,json; print(json.dumps({"name":"note.txt","content_type":"text/plain","size_bytes":5,"content_base64":base64.b64encode(b"hello").decode()}))')"
UP_CODE="$(curl -sS -o /tmp/aura-attach-up.json -w '%{http_code}' -X POST \
  "http://127.0.0.1:18084/v1/attachments" "${H[@]}" -d "$BODY")"
if [[ "$UP_CODE" == "501" ]] && grep -q 'transit_unconfigured' /tmp/aura-attach-up.json; then
  fail "live OpenBao Transit is required for encrypted upload (AURA_OPENBAO_ADDR/TOKEN)"
fi
[[ "$UP_CODE" == "200" ]] || fail "upload expected 200 got $UP_CODE $(cat /tmp/aura-attach-up.json)"
grep -q '"kid"' /tmp/aura-attach-up.json || fail "upload missing enc.kid: $(cat /tmp/aura-attach-up.json)"
grep -q '/refs/' /tmp/aura-attach-up.json || fail "upload key not under refs/"
ok "encrypted upload"

BAD="$(curl -sS -o /tmp/aura-attach-bad.json -w '%{http_code}' -X POST \
  "http://127.0.0.1:18084/v1/attachments" "${H[@]}" \
  -d '{"name":"x.bin","content_type":"application/octet-stream","size_bytes":1,"content_base64":"eA=="}')"
[[ "$BAD" == "400" ]] || fail "expected mime_denied 400 got $BAD"
ok "mime deny"

echo "smoke-chat-attachments: PASS (live)"
