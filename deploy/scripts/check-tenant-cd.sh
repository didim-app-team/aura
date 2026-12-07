#!/usr/bin/env bash
# Static gate: tenant_cd host apply (.factory/cd.yaml + apply-ghcr-pin.sh).
# GitHub-hosted runners cannot reach the lab cluster — no deploy.yml.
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
[[ ! -f "$WF" ]] || fail "deploy.yml must not exist (host kubectl; cloud runners cannot reach the cluster)"
[[ -f "$APPLY" ]] || fail "missing $APPLY"
[[ -f "$LIB" ]] || fail "missing $LIB"

grep -Eq '^driver:\s*host\s*$' "$CD" || fail "cd.yaml driver must be host"
grep -Eq '^script:\s*deploy/scripts/apply-ghcr-pin\.sh\s*$' "$CD" || fail "cd.yaml script must be apply-ghcr-pin.sh"
grep -Eq '^ref:\s*main\s*$' "$CD" || fail "cd.yaml ref must be main"
grep -Eq '^image_input:\s*image_tag\s*$' "$CD" || fail "cd.yaml image_input must be image_tag"
if grep -Eq '^workflow:' "$CD"; then
  fail "cd.yaml must not set workflow: (workflow_dispatch contract)"
fi

# shellcheck source=ghcr-pin-lib.sh
source "$LIB"
TAG="$(normalize_image_tag 0c08a5298fc9d0b5454178c10bfeeadd646e10a8)"
[[ "$TAG" == "sha-0c08a52" ]] || fail "normalize_image_tag full sha → sha-0c08a52 (got $TAG)"
TAG2="$(normalize_image_tag sha-9c784b4)"
[[ "$TAG2" == "sha-9c784b4" ]] || fail "normalize_image_tag sha- short (got $TAG2)"

grep -q 'driver: host' "$DOC" || fail "ghcr-images.md must describe driver: host"
grep -q 'apply-ghcr-pin.sh' "$DOC" || fail "ghcr-images.md must name apply-ghcr-pin.sh"
if grep -q 'AURA_KUBECONFIG' "$DOC"; then
  fail "ghcr-images.md must not require AURA_KUBECONFIG"
fi
grep -q 'cd.yaml' "$AGENTS" || fail "AGENTS must list cd.yaml"
grep -q 'apply-ghcr-pin.sh' "$AGENTS" || fail "AGENTS must name apply-ghcr-pin.sh"
if grep -q 'deploy.yml' "$AGENTS"; then
  fail "AGENTS must not list deploy.yml"
fi
grep -Eq 'driver: host|호스트 kubectl' "$ROADMAP" || fail "ROADMAP must record host apply"

ok "tenant_cd host apply + pin normalize"
echo "check-tenant-cd: PASS"
