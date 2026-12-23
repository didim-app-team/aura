#!/usr/bin/env bash
# Copy Pooler DSN into Function namespace secret aura-agent-pg (agent-invoke only).
# Does not print the DSN or password.
set -euo pipefail

AURA_NS="${AURA_NS:-aura}"
FN_NS="${FN_NS:-default}"
SECRET_NAME="${SECRET_NAME:-aura-agent-pg}"

fail() { echo "FAIL: $*" >&2; exit 1; }

need() { command -v "$1" >/dev/null 2>&1 || fail "need $1"; }
need kubectl
need python3

HOST="$(kubectl -n "$AURA_NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
PORT="$(kubectl -n "$AURA_NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_PORT}')"
NAME="$(kubectl -n "$AURA_NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n "$AURA_NS" get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
PASS="$(kubectl -n "$AURA_NS" get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"

[[ -n "$HOST" && -n "$PORT" && -n "$NAME" && -n "$USER" && -n "$PASS" ]] \
  || fail "missing Pooler DSN env (aura-pg-app / aura-pg-dsn)"
[[ "$HOST" == *pooler* ]] || fail "AURA_DATABASE_HOST must be the Pooler service"

DSN="$(
  HOST="$HOST" PORT="$PORT" NAME="$NAME" USER="$USER" PASS="$PASS" python3 - <<'PY'
import os, urllib.parse
user = urllib.parse.quote(os.environ["USER"], safe="")
password = urllib.parse.quote(os.environ["PASS"], safe="")
host = os.environ["HOST"]
port = os.environ["PORT"]
name = os.environ["NAME"]
print(f"postgresql://{user}:{password}@{host}:{port}/{name}")
PY
)"

kubectl -n "$FN_NS" create secret generic "$SECRET_NAME" \
  --from-literal=AURA_DATABASE_URL="$DSN" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null

echo "OK: secret/${SECRET_NAME} in ns ${FN_NS}"
