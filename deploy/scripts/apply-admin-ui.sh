#!/usr/bin/env bash
# Apply control-admin + Admin UI images to ns aura (Pooler + baked nginx).
# Prerequisites: aura ns · aura-pg-pooler · aura-pg-dsn · aura-pg-app · docker.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SQL="$ROOT/deploy/sql/control_meta.sql"
ACL_SQL="$ROOT/deploy/sql/control_acl.sql"
FEEDBACK_SQL="$ROOT/deploy/sql/control_chat_feedback.sql"
USER_SECRETS_SQL="$ROOT/deploy/sql/control_user_secrets.sql"
ATTACHMENTS_SQL="$ROOT/deploy/sql/control_attachments.sql"

need() { command -v "$1" >/dev/null 2>&1 || { echo "need $1" >&2; exit 1; }; }
need kubectl
need python3
need docker

# Non-destructive ensure only (CREATE IF NOT EXISTS). Lab wipe: init-control-meta.sh.
echo "== ensure control_meta DDL (preserve rows) =="
if grep -Eqi 'DROP[[:space:]]+TABLE' "$SQL"; then
  echo "FAIL: $SQL must not DROP TABLE on apply path — use init-control-meta.sh" >&2
  exit 1
fi
PASS="$(kubectl -n aura get secret aura-pg-app -o jsonpath='{.data.password}' | python3 -c 'import sys,base64; print(base64.b64decode(sys.stdin.read()).decode())')"
HOST="$(kubectl -n aura get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_HOST}')"
DB="$(kubectl -n aura get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_NAME}')"
USER="$(kubectl -n aura get cm aura-pg-dsn -o jsonpath='{.data.AURA_DATABASE_USER}')"
kubectl -n aura delete pod aura-admin-ddl --ignore-not-found --wait=true >/dev/null 2>&1 || true
kubectl -n aura run aura-admin-ddl --restart=Never --image=postgres:16-alpine \
  --env="PGPASSWORD=${PASS}" --command -- \
  sleep 120 >/dev/null
kubectl -n aura wait --for=condition=Ready pod/aura-admin-ddl --timeout=90s >/dev/null
kubectl -n aura cp "$SQL" aura-admin-ddl:/tmp/control_meta.sql
kubectl -n aura exec aura-admin-ddl -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_meta.sql
if [[ -f "$ACL_SQL" ]]; then
  if grep -Eqi 'DROP[[:space:]]+TABLE' "$ACL_SQL"; then
    echo "FAIL: $ACL_SQL must not DROP TABLE on apply path" >&2
    exit 1
  fi
  kubectl -n aura cp "$ACL_SQL" aura-admin-ddl:/tmp/control_acl.sql
  kubectl -n aura exec aura-admin-ddl -- \
    psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_acl.sql
  echo "OK: control_acl DDL ensured"
fi
if [[ -f "$FEEDBACK_SQL" ]]; then
  if grep -Eqi 'DROP[[:space:]]+TABLE' "$FEEDBACK_SQL"; then
    echo "FAIL: $FEEDBACK_SQL must not DROP TABLE on apply path" >&2
    exit 1
  fi
  kubectl -n aura cp "$FEEDBACK_SQL" aura-admin-ddl:/tmp/control_chat_feedback.sql
  kubectl -n aura exec aura-admin-ddl -- \
    psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_chat_feedback.sql
  echo "OK: control_chat_feedback DDL ensured"
fi
if [[ -f "$USER_SECRETS_SQL" ]]; then
  if grep -Eqi 'DROP[[:space:]]+TABLE' "$USER_SECRETS_SQL"; then
    echo "FAIL: $USER_SECRETS_SQL must not DROP TABLE on apply path" >&2
    exit 1
  fi
  kubectl -n aura cp "$USER_SECRETS_SQL" aura-admin-ddl:/tmp/control_user_secrets.sql
  kubectl -n aura exec aura-admin-ddl -- \
    psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_user_secrets.sql
  echo "OK: control_user_secrets DDL ensured"
fi
# Must exist before the control-admin image that records uploads (presign fails without it).
if grep -Eqi 'DROP[[:space:]]+TABLE' "$ATTACHMENTS_SQL"; then
  echo "FAIL: $ATTACHMENTS_SQL must not DROP TABLE on apply path" >&2
  exit 1
fi
kubectl -n aura cp "$ATTACHMENTS_SQL" aura-admin-ddl:/tmp/control_attachments.sql
kubectl -n aura exec aura-admin-ddl -- \
  psql -h "$HOST" -U "$USER" -d "$DB" -v ON_ERROR_STOP=1 -f /tmp/control_attachments.sql
echo "OK: control_attachments DDL ensured"
kubectl -n aura delete pod aura-admin-ddl --wait=false >/dev/null 2>&1 || true
echo "OK: control_meta DDL ensured (rows preserved)"


echo "== images =="
bash "$ROOT/deploy/scripts/build-admin-images.sh"

echo "== retire code ConfigMaps =="
kubectl -n aura delete configmap \
  aura-control-admin-app aura-admin-ui-dist aura-admin-ui-nginx \
  --ignore-not-found

echo "== apply kustomize =="
kubectl apply -k "$ROOT/deploy/k8s/control-admin"
kubectl apply -k "$ROOT/deploy/k8s/admin-ui"

# control-admin SA needs list/get/create/update on default Secrets.
# Apply RBAC only — mcp-secrets kustomize would rewrite placeholder Secret values.
echo "== control-admin secrets RBAC =="
kubectl apply -f "$ROOT/deploy/k8s/mcp-secrets/rbac-control-admin-secrets.yaml"
# Bundle input secrets ns + RBAC (no Secret values in this kustomize).
kubectl apply -k "$ROOT/deploy/k8s/mcp-input-secrets"

# Lab: bake just built :local (kustomize pins ghcr sha-* which may be unpullable offline).
# :local tag is unchanged across rebuilds → must restart or pods keep stale layers.
echo "== pin local images =="
kubectl -n aura set image deploy/aura-control-admin control-admin=aura/control-admin:local
kubectl -n aura set image deploy/aura-admin-ui admin-ui=aura/admin-ui:local
kubectl -n aura rollout restart deploy/aura-control-admin deploy/aura-admin-ui

echo "== rollout =="
kubectl -n aura rollout status deploy/aura-control-admin --timeout=180s
kubectl -n aura rollout status deploy/aura-admin-ui --timeout=120s

echo
echo "apply-admin-ui: PASS"
echo "  port-forward: kubectl -n aura port-forward svc/aura-admin-ui 18080:8080"
echo "  open http://localhost:18080/chat/  (Chat UI bake)"
echo "  Bearer=ops-dev-token (ops /v1)"
