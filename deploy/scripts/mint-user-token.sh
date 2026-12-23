#!/usr/bin/env bash
# Ten-minute user token for the lab smokes: same form as aura-auth (crates/aura-principal).
# Usage: mint-user-token.sh <tenant uuid> <principal id>
# Secret: AURA_HMAC_SECRET, else the one deploy/aura-auth runs with. For people, log in instead.
set -euo pipefail
[[ $# == 2 && -n "$1" && -n "$2" ]] || { echo "usage: $0 <tenant> <principal>" >&2; exit 2; }
SECRET="${AURA_HMAC_SECRET:-$(kubectl -n "${AURA_NS:-aura}" get deploy aura-auth \
  -o jsonpath='{.spec.template.spec.containers[0].env[?(@.name=="AURA_HMAC_SECRET")].value}')}"
[[ -n "$SECRET" ]] || { echo "FAIL: AURA_HMAC_SECRET not set and not in deploy/aura-auth" >&2; exit 1; }
# Secret through the environment, not the command line (visible in ps).
AURA_HMAC_SECRET="$SECRET" python3 - "$1" "$2" <<'PY'
import base64, hashlib, hmac, json, os, sys, time
claims = {"tenant_id": sys.argv[1], "principal_id": sys.argv[2], "exp": int(time.time()) + 600}
body = base64.urlsafe_b64encode(json.dumps(claims).encode()).rstrip(b"=")
sig = hmac.new(os.environ["AURA_HMAC_SECRET"].encode(), body, hashlib.sha256).hexdigest()
print(f"{body.decode()}.{sig}")
PY
