#!/usr/bin/env bash
# Gate: secrets_ref = K8s Secret (lab) — docs · resolver · manifests · Function mounts.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/secrets-k8s-ref.md"
DESIGN="$ROOT/services/secrets-resolver/DESIGN.md"
RESOLVER_JS="$ROOT/services/secrets-resolver/resolve-secrets.js"
RESOLVER_PY="$ROOT/services/secrets-resolver/resolve_secrets.py"
K8S="$ROOT/deploy/k8s/mcp-secrets"
SECRET_YAML="$K8S/secret-aura-naver-search.yaml"
RBAC_YAML="$K8S/rbac-mcp-invoke.yaml"
AGENTS="$ROOT/AGENTS.md"
RESOLVE_DOC="$ROOT/deploy/docs/svc-control-resolve.md"
SCAFFOLD="$ROOT/scaffolds/mcp-nodejs/README.md"
BUNDLE_FACTORY="$ROOT/services/mcp-invoke/nodejs/bundle-factory.js"
PY_FACTORY="$ROOT/services/mcp-invoke/python/factory.py"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$RESOLVER_JS" ]] || fail "missing resolve-secrets.js"
[[ -f "$RESOLVER_PY" ]] || fail "missing resolve_secrets.py"
[[ -f "$SECRET_YAML" ]] || fail "missing dummy Secret YAML"
[[ -f "$RBAC_YAML" ]] || fail "missing RBAC YAML"
[[ -d "$K8S" ]] || fail "missing deploy/k8s/mcp-secrets"

grep -Eq 'k8s:secret/' "$DOC" || fail "doc must lock k8s:secret/<name>"
grep -Eqi 'Non-goals' "$DOC" || fail "doc must state Non-goals"
grep -Eq 'aura-naver-search' "$DOC" || fail "doc must name aura-naver-search"
grep -Eq '/secrets/' "$DOC" || fail "doc must lock Fission mount path"
grep -Eq 'OpenBao' "$DOC" || fail "doc must keep OpenBao as Non-goal/follow-up"
grep -Eq 'etcd' "$DOC" || fail "doc must mention etcd encryption checklist"
grep -Eq 'secrets-k8s-ref' "$AGENTS" || fail "AGENTS must list secrets-k8s-ref"
grep -Eq 'mcp-secrets|secrets-resolver' "$AGENTS" || fail "AGENTS must list mcp-secrets / secrets-resolver"
grep -Eq 'SecretResolver|k8s:secret|secrets-k8s-ref' "$RESOLVE_DOC" \
  || fail "svc-control-resolve must point at k8s SecretResolver"
grep -Eq 'k8s:secret/aura-naver-search' "$SCAFFOLD" \
  || fail "mcp-nodejs README must use k8s:secret/aura-naver-search"
grep -Eq 'materializeSecrets|resolveSecrets' "$BUNDLE_FACTORY" \
  || fail "bundle-factory must materialize secrets_ref"
grep -Eq 'materialize_secrets|resolve_secrets' "$PY_FACTORY" \
  || fail "python factory must materialize secrets_ref"

grep -Eq 'REPLACE_ME_NAVER_CLIENT_ID' "$SECRET_YAML" \
  || fail "Secret YAML must use REPLACE_ME placeholders (no real keys)"
grep -Eq 'REPLACE_ME_NAVER_CLIENT_SECRET' "$SECRET_YAML" \
  || fail "Secret YAML must placeholder client_secret"
grep -Eq 'resourceNames:\s*\[aura-naver-search\]|resourceNames: \[\"aura-naver-search\"\]' "$RBAC_YAML" \
  || grep -Eq 'aura-naver-search' "$RBAC_YAML" \
  || fail "RBAC must restrict resourceNames to aura-naver-search"
grep -Eq 'name: aura-mcp-invoke' "$RBAC_YAML" || fail "RBAC must define SA aura-mcp-invoke"

for fn in \
  "$ROOT/deploy/k8s/mcp-invoke/function.yaml" \
  "$ROOT/deploy/k8s/mcp-invoke-rpc/function.yaml" \
  "$ROOT/deploy/k8s/mcp-invoke-py/function.yaml" \
  "$ROOT/deploy/k8s/mcp-invoke-rpc-py/function.yaml"
do
  grep -Eq 'name: aura-naver-search' "$fn" \
    || fail "$fn must mount aura-naver-search"
done

ok "doc + manifests + Function mounts"

node "$ROOT/services/secrets-resolver/resolve-secrets.selftest.js" \
  || fail "resolve-secrets.selftest failed"
node "$ROOT/services/mcp-invoke/nodejs/handler.selftest.js" \
  || fail "mcp-invoke handler.selftest failed"

if [[ -x "$ROOT/.venv/bin/pytest" ]]; then
  (cd "$ROOT/services/secrets-resolver" && "$ROOT/.venv/bin/pytest" -q test_resolve_secrets.py) \
    || fail "python resolve_secrets tests failed"
  (cd "$ROOT/services/mcp-invoke/python" && "$ROOT/.venv/bin/pytest" -q test_factory.py) \
    || fail "python factory tests failed"
else
  echo "WARN: .venv/bin/pytest missing — skip python tests"
fi

ok "selftests"
echo "check-secrets-k8s-ref: PASS"
