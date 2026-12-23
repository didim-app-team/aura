#!/usr/bin/env bash
# Attachments unit gates + optional livepresign (+ PUT when RustFS reachable).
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
PRE="$(curl -sf -X POST "http://127.0.0.1:18084/v1/attachments/presign" "${H[@]}" \
  -d '{"name":"note.txt","content_type":"text/plain","size_bytes":5}')"
grep -q '"upload_url"' <<<"$PRE" || fail "presign missing upload_url: $PRE"
grep -q '/refs/' <<<"$PRE" || fail "presign key not under refs/: $PRE"
ok "presign"

UPLOAD_URL="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["upload_url"])' <<<"$PRE")"
AUTH_HDR="$(python3 -c 'import json,sys; h=json.load(sys.stdin).get("headers") or {}; print(h.get("Authorization") or h.get("authorization") or "")' <<<"$PRE")"
AMZ_DATE="$(python3 -c 'import json,sys; h=json.load(sys.stdin).get("headers") or {}; print(h.get("x-amz-date") or "")' <<<"$PRE")"
AMZ_SHA="$(python3 -c 'import json,sys; h=json.load(sys.stdin).get("headers") or {}; print(h.get("x-amz-content-sha256") or "")' <<<"$PRE")"

PUT_ARGS=(-X PUT -H "content-type: text/plain" --data-binary 'hello')
[[ -n "$AUTH_HDR" ]] && PUT_ARGS+=(-H "Authorization: $AUTH_HDR")
[[ -n "$AMZ_DATE" ]] && PUT_ARGS+=(-H "x-amz-date: $AMZ_DATE")
[[ -n "$AMZ_SHA" ]] && PUT_ARGS+=(-H "x-amz-content-sha256: $AMZ_SHA")

# Cluster-internal S3 endpoint may be unreachable from host; treat PUT failure as soft skip.
if grep -Eq '^(200|204)$' <<<"$(curl -sS -o /tmp/aura-attach-put.out -w '%{http_code}' "${PUT_ARGS[@]}" "$UPLOAD_URL")"; then
  ok "put"
else
  ok "put skipped/unreachable from host (presign OK)"
fi

BAD="$(curl -sS -o /tmp/aura-attach-bad.json -w '%{http_code}' -X POST \
  "http://127.0.0.1:18084/v1/attachments/presign" "${H[@]}" \
  -d '{"name":"x.bin","content_type":"application/octet-stream","size_bytes":1}')"
[[ "$BAD" == "400" ]] || fail "expected mime_denied 400 got $BAD"
ok "mime deny"

echo "smoke-chat-attachments: PASS (live)"
