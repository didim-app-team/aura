#!/usr/bin/env bash
# Static gate: factory tenant_cd (.factory/cd.yaml + deploy.yml + pin script).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CD="$ROOT/.factory/cd.yaml"
WF="$ROOT/.github/workflows/deploy.yml"
APPLY="$ROOT/deploy/scripts/apply-ghcr-pin.sh"
LIB="$ROOT/deploy/scripts/ghcr-pin-lib.sh"
DOC="$ROOT/deploy/docs/ghcr-images.md"
AGENTS="$ROOT/AGENTS.md"
ROADMAP="$ROOT/ROADMAP.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$CD" ]] || fail "missing $CD"
[[ -f "$WF" ]] || fail "missing $WF"
[[ -f "$APPLY" ]] || fail "missing $APPLY"
[[ -f "$LIB" ]] || fail "missing $LIB"

grep -Eq '^workflow:\s*deploy\.yml\s*$' "$CD" || fail "cd.yaml workflow must be deploy.yml"
grep -Eq '^ref:\s*main\s*$' "$CD" || fail "cd.yaml ref must be main"
grep -Eq '^image_input:\s*image_tag\s*$' "$CD" || fail "cd.yaml image_input must be image_tag"

grep -q 'workflow_dispatch' "$WF" || fail "deploy.yml must be workflow_dispatch"
grep -q 'environment' "$WF" || fail "deploy.yml must accept environment input"
grep -q 'image_tag' "$WF" || fail "deploy.yml must accept image_tag input"
grep -q 'apply-ghcr-pin.sh' "$WF" || fail "deploy.yml must call apply-ghcr-pin.sh"
grep -q 'AURA_KUBECONFIG' "$WF" || fail "deploy.yml must document/use AURA_KUBECONFIG"

# shellcheck source=ghcr-pin-lib.sh
source "$LIB"
TAG="$(normalize_image_tag 0c08a5298fc9d0b5454178c10bfeeadd646e10a8)"
[[ "$TAG" == "sha-0c08a52" ]] || fail "normalize_image_tag full sha → sha-0c08a52 (got $TAG)"
TAG2="$(normalize_image_tag sha-9c784b4)"
[[ "$TAG2" == "sha-9c784b4" ]] || fail "normalize_image_tag sha- short (got $TAG2)"

grep -q 'tenant_cd\|cd.yaml\|deploy.yml' "$DOC" || fail "ghcr-images.md must describe tenant_cd / deploy"
grep -q 'cd.yaml\|tenant.cd\|deploy.yml' "$AGENTS" || fail "AGENTS must list cd.yaml or deploy.yml"
grep -q 'GHCR.*컷오버\|tenant_cd\|cd.yaml' "$ROADMAP" || fail "ROADMAP must record GHCR cutover / tenant_cd"

ok "tenant_cd cd.yaml + deploy.yml + pin normalize"
echo "check-tenant-cd: PASS"
