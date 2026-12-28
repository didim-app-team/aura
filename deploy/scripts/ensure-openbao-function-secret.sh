#!/usr/bin/env bash
# Fission Function Secret default/aura-openbao. control-admin and erase read aura/aura-openbao as env.
# Function CRD has no env: agent-invoke mounts /secrets/default/aura-openbao/{AURA_OPENBAO_ADDR,AURA_OPENBAO_TOKEN}.
# Live OpenBao is ROADMAP @eric/M5. Empty placeholder lets the Function specialize; decrypt stays fail-closed.
# If aura/aura-openbao has ADDR+TOKEN, copy them to default. Do not print secret values.
set -euo pipefail

AURA_NS="${AURA_NS:-aura}"
FN_NS="${FN_NS:-default}"
SECRET_NAME="${SECRET_NAME:-aura-openbao}"

fail() { echo "FAIL: $*" >&2; exit 1; }
command -v kubectl >/dev/null 2>&1 || fail "need kubectl"
command -v python3 >/dev/null 2>&1 || fail "need python3"

secret_json() {
  kubectl -n "$1" get secret "$SECRET_NAME" --ignore-not-found -o json
}

key_of() {
  python3 -c '
import base64, json, sys
raw = sys.stdin.read().strip()
if not raw:
    print("")
    raise SystemExit
data = json.loads(raw).get("data") or {}
val = data.get(sys.argv[1]) or ""
print(base64.b64decode(val).decode("utf-8") if val else "")
' "$1"
}

AURA_JSON="$(secret_json "$AURA_NS")"
ADDR="$(printf '%s' "$AURA_JSON" | key_of AURA_OPENBAO_ADDR)"
TOKEN="$(printf '%s' "$AURA_JSON" | key_of AURA_OPENBAO_TOKEN)"
FN_JSON="$(secret_json "$FN_NS")"

if [[ -z "$ADDR" || -z "$TOKEN" ]]; then
  if [[ -n "$FN_JSON" ]]; then
    echo "OK: secret/$SECRET_NAME already in ns $FN_NS"
    exit 0
  fi
  ADDR=""
  TOKEN=""
fi

python3 - "$FN_NS" "$SECRET_NAME" "$ADDR" "$TOKEN" <<'PY' | kubectl apply -f - >/dev/null
import json, sys
ns, name, addr, token = sys.argv[1:]
print(json.dumps({
    "apiVersion": "v1",
    "kind": "Secret",
    "type": "Opaque",
    "metadata": {
        "name": name,
        "namespace": ns,
        "labels": {"app.kubernetes.io/part-of": "aura", "app.kubernetes.io/name": name},
    },
    "stringData": {"AURA_OPENBAO_ADDR": addr, "AURA_OPENBAO_TOKEN": token},
}))
PY
echo "OK: secret/$SECRET_NAME in ns $FN_NS"
