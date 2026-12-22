#!/usr/bin/env bash
# Gate: bundle input items · personal secrets · bindings (offline — no cluster).
# Contract: deploy/docs/bundle-inputs-user-secrets.md
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/bundle-inputs-user-secrets.md"
PY="${PYTHON:-$ROOT/.venv/bin/python}"
[[ -x "$PY" ]] || PY="$(command -v python3)"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
for s in 'user_editable' 'inputs_required' 'secrets_personal_unresolved' 'inputs_admin_value_missing' \
         'aura-mcp-secrets' 'config.schema.json' 'user_meta_items' 'secret_in_use'; do
  grep -q "$s" "$DOC" || fail "doc must mention $s"
done
grep -q 'bundle-inputs-user-secrets' "$ROOT/AGENTS.md" || fail "AGENTS must link the design doc"
grep -q 'bundle-inputs-user-secrets' "$ROOT/ARCHITECTURE.md" || fail "ARCHITECTURE must link the design doc"
ok "docs"

# DDL: columns + tables + RLS + apply path.
grep -q 'inputs JSONB' "$ROOT/deploy/sql/control_meta.sql" || fail "control_meta.sql must add source_meta.inputs"
grep -q 'secret_refs JSONB' "$ROOT/deploy/sql/control_meta.sql" || fail "control_meta.sql must add source_meta.secret_refs"
USQL="$ROOT/deploy/sql/control_user_secrets.sql"
for s in 'control_user_secrets' 'user_meta_items' 'FORCE ROW LEVEL SECURITY' 'ON DELETE RESTRICT' 'PRIMARY KEY (overlay_id, key)'; do
  grep -q "$s" "$USQL" || fail "control_user_secrets.sql must contain $s"
done
if grep -Eq 'CREATE TABLE.*control_input_bindings' "$USQL"; then
  fail "control_input_bindings must be removed from control_user_secrets.sql"
fi
# apply-admin-ui.sh aborts on table drops in any ensure SQL — catch it here, before deploy.
for f in control_meta control_acl control_chat_feedback control_user_secrets; do
  if grep -Eqi 'DROP[[:space:]]+TABLE' "$ROOT/deploy/sql/$f.sql"; then
    fail "$f.sql must not DROP TABLE on apply path — wipe is control_meta_reset.sql"
  fi
done
grep -q 'control_user_secrets.sql' "$ROOT/deploy/scripts/apply-control-ddl.sh" || fail "apply-control-ddl must apply control_user_secrets.sql"
ok "DDL"

# Manifests: namespace + RBAC (mcp-invoke get only).
K8S="$ROOT/deploy/k8s/mcp-input-secrets"
grep -q 'name: aura-mcp-secrets' "$K8S/namespace.yaml" || fail "namespace aura-mcp-secrets"
grep -q 'name: aura-mcp-input-reader$' "$K8S/rbac-mcp-invoke-read.yaml" || fail "reader SA aura-mcp-input-reader"
grep -q 'kubernetes.io/service-account-token' "$K8S/rbac-mcp-invoke-read.yaml" || fail "reader token Secret"
for f in mcp-invoke mcp-invoke-rpc mcp-invoke-py mcp-invoke-rpc-py; do
  grep -q 'aura-mcp-input-reader-token' "$ROOT/deploy/k8s/$f/function.yaml" || fail "$f Function must mount the reader token"
done
if grep -Eq 'verbs:.*(list|watch|create|update|delete)' "$K8S/rbac-mcp-invoke-read.yaml"; then
  fail "mcp-invoke RBAC must be get-only"
fi
grep -q 'aura-control-admin' "$K8S/rbac-control-admin.yaml" || fail "control-admin RBAC"
for s in apply-product.sh apply-admin-ui.sh apply-ghcr-pin.sh; do
  grep -q 'mcp-input-secrets' "$ROOT/deploy/scripts/$s" || fail "$s must apply deploy/k8s/mcp-input-secrets"
done
if command -v kubectl >/dev/null 2>&1; then
  kubectl kustomize "$K8S" >/dev/null || fail "kustomize mcp-input-secrets"
fi
ok "manifests"

# Archives ship the selector next to the handler.
grep -q 'select-inputs.js' "$ROOT/deploy/scripts/build-mcp-invoke-archive.sh" || fail "node archive must ship select-inputs.js"
grep -q 'select_inputs.py' "$ROOT/deploy/scripts/build-mcp-invoke-python-archive.sh" || fail "python archive must ship select_inputs.py"
"$PY" - "$ROOT" <<'PYEOF' || fail "function archives must contain the selectors"
import sys, zipfile
root = sys.argv[1]
want = {
    'deploy/k8s/mcp-invoke/archive.zip': 'select-inputs.js',
    'deploy/k8s/mcp-invoke-rpc/archive.zip': 'select-inputs.js',
    'deploy/k8s/mcp-invoke-py/archive.zip': 'select_inputs.py',
    'deploy/k8s/mcp-invoke-rpc-py/archive.zip': 'select_inputs.py',
}
for rel, name in want.items():
    names = zipfile.ZipFile(f"{root}/{rel}").namelist()
    if not any(n.endswith(name) for n in names):
        sys.exit(f"{rel} lacks {name}")
PYEOF
ok "archives"

# Scaffold schemas are valid inputs.
node -e "
const { validateInputs } = require('$ROOT/services/control/inputs-schema');
for (const s of ['mcp-nodejs', 'mcp-python']) validateInputs(require('$ROOT/scaffolds/' + s + '/config.schema.json'));
" || fail "scaffold config.schema.json invalid"
ok "scaffold config.schema.json"

# Unit tests (server · resolver · mcp-invoke · UIs).
node "$ROOT/services/control/inputs-schema.selftest.js" >/dev/null
node "$ROOT/services/control/inputs-admin.selftest.js" >/dev/null
node "$ROOT/services/control/resolve-bindings.selftest.js" >/dev/null
node "$ROOT/services/control/secrets-store.selftest.js" >/dev/null
node "$ROOT/services/control/admin-http.selftest.js" >/dev/null
node "$ROOT/services/control/principal-hmac.selftest.js" >/dev/null
node "$ROOT/services/secrets-resolver/select-inputs.selftest.js" >/dev/null
node "$ROOT/services/mcp-invoke/nodejs/handler.selftest.js" >/dev/null
ok "node selftests"

if "$PY" -c 'import pytest' 2>/dev/null; then
  (cd "$ROOT/services/secrets-resolver" && "$PY" -m pytest -q test_select_inputs.py >/dev/null) \
    || fail "secrets-resolver pytest"
  ok "python select_inputs"
else
  echo "SKIP: pytest not installed (python select_inputs)"
fi

if [[ -d "$ROOT/services/admin-ui/node_modules" ]]; then
  (cd "$ROOT/services/admin-ui" && npx vitest run src/lib/bundle-inputs.test.ts >/dev/null) || fail "admin-ui bundle-inputs"
  ok "admin-ui bundle-inputs"
else
  echo "SKIP: services/admin-ui/node_modules missing (npm ci)"
fi
if [[ -d "$ROOT/services/chat-ui/node_modules" ]]; then
  (cd "$ROOT/services/chat-ui" && npx vitest run src/lib/my-inputs.test.ts >/dev/null) || fail "chat-ui my-inputs"
  ok "chat-ui my-inputs"
else
  echo "SKIP: services/chat-ui/node_modules missing (npm ci)"
fi

echo "check-bundle-inputs: PASS"
