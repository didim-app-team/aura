#!/usr/bin/env bash
# Static gate: GHCR image publish + lab/cluster pin policy (sha-<short>).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/ghcr-images.md"
WF="$ROOT/.github/workflows/images.yml"
AGENTS="$ROOT/AGENTS.md"
ROADMAP="$ROOT/ROADMAP.md"
# shellcheck source=ghcr-pin-lib.sh
source "$ROOT/deploy/scripts/ghcr-pin-lib.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$WF" ]] || fail "missing $WF"

grep -q 'latest' "$DOC" || fail "doc must name latest tag"
grep -q 'sha-' "$DOC" || fail "doc must name sha-<short> tag"
grep -Eq '최근 3|keep.?3|retain.?3|keep-n-tagged:\s*3' "$DOC" \
  || fail "doc must retain last 3 sha tags"
grep -q 'ghcr-pull\|imagePullSecrets' "$DOC" || fail "doc must name ghcr-pull / imagePullSecrets"
grep -Eq '컷오버|cutover|tenant_cd|deploy\.yml' "$DOC" || fail "doc must describe GHCR cutover / tenant_cd"

PRODUCT_IMAGES=(
  aura-gateway
  aura-llm-gateway
  aura-nats-rpc-bridge
  aura-nats-task-bridge
  aura-control-admin
  aura-control-resolve
  aura-egress-proxy
  aura-admin-ui
  aura-memory-capture
  aura-memory-recall
  aura-memory-batch
  aura-compliance-erase
  aura-auth
  aura-otlp-ingester
  aura-eval-job
  aura-backup
)

for img in gateway llm-gateway control-admin control-resolve egress-proxy admin-ui \
  nats-rpc-bridge nats-task-bridge memory-capture memory-recall memory-batch \
  compliance-erase auth otlp-ingester eval-job backup; do
  grep -q "$img" "$DOC" || fail "doc must list $img"
  grep -q "aura-$img\|aura-${img}" "$WF" || fail "workflow must build aura-$img"
done

# Tags are written only in merge; cleanup must retain the same package set.
merge_names="$(awk '/^  merge:/{p=1} /^  cleanup:/{p=0} p' "$WF" | grep -E '^\s+- aura-' | sed 's/^[[:space:]]*-[[:space:]]*//' || true)"
cleanup_names="$(awk '/^  cleanup:/{p=1} /^  [a-z]/{if(/^  cleanup:/)next; p=0} p' "$WF" | grep -E '^\s+- aura-' | sed 's/^[[:space:]]*-[[:space:]]*//' || true)"
for pkg in "${PRODUCT_IMAGES[@]}"; do
  grep -qx "$pkg" <<<"$merge_names" || fail "workflow merge matrix must include $pkg"
  grep -qx "$pkg" <<<"$cleanup_names" || fail "workflow cleanup matrix must include $pkg"
done

# apply-ghcr-pin must cover auth (and every GHCR product deploy/cron)
rows="$(ghcr_workload_rows)"
grep -q '|auth$' <<<"$rows" || fail "ghcr_workload_rows must include auth deploy"
grep -q '|otlp-ingester$' <<<"$rows" || fail "ghcr_workload_rows must include otlp-ingester deploy"
grep -q 'services/otlp-ingester/Dockerfile' "$WF" || fail "workflow must build otlp-ingester"
grep -q 'services/auth/' "$WF" || fail "workflow paths/matrix must cover services/auth"

grep -q 'ghcr.io' "$WF" || fail "workflow must push to ghcr.io"
grep -q 'latest' "$WF" || fail "workflow must tag latest"
grep -Eq 'sha-|type=sha' "$WF" || fail "workflow must tag sha-<short>"
grep -Eq 'keep-n-tagged:\s*['\''\"]?3['\''\"]?' "$WF" \
  || fail "workflow cleanup must keep-n-tagged: 3"
grep -q 'linux/amd64' "$WF" || fail "workflow must build linux/amd64"
grep -q 'linux/arm64' "$WF" || fail "workflow must build linux/arm64"
grep -q 'ubuntu-24.04-arm' "$WF" || fail "workflow must use ubuntu-24.04-arm for arm64"
grep -Eq 'imagetools create|push-by-digest' "$WF" \
  || fail "workflow must merge multi-arch via imagetools / push-by-digest"
grep -q 'linux/amd64' "$DOC" || fail "doc must name linux/amd64"
grep -q 'linux/arm64' "$DOC" || fail "doc must name linux/arm64"

grep -q 'services/control/Dockerfile.resolve' "$WF" || fail "workflow must build control-resolve"
grep -q 'services/memory/Dockerfile.capture' "$WF" || fail "workflow must build memory-capture"
grep -q 'services/memory/Dockerfile.recall' "$WF" || fail "workflow must build memory-recall"
grep -q 'services/memory/Dockerfile.batch' "$WF" || fail "workflow must build memory-batch"
grep -q 'services/compliance/Dockerfile' "$WF" || fail "workflow must build compliance-erase"
grep -q 'services/gateway/Dockerfile' "$WF" || fail "gateway must use services/gateway/Dockerfile"
grep -q 'services/admin-ui/Dockerfile' "$WF" || fail "admin-ui must use root context Dockerfile"

grep -q 'ghcr-images.md' "$AGENTS" || fail "AGENTS §1 must list ghcr-images.md"
grep -q 'images.yml' "$AGENTS" || fail "AGENTS must name .github/workflows/images.yml"
grep -q 'deploy.yml\|cd.yaml' "$AGENTS" || fail "AGENTS must name deploy.yml or cd.yaml"
grep -q 'ghcr-images\|GHCR\|tenant_cd\|cd.yaml' "$ROADMAP" || fail "ROADMAP must record ghcr / tenant_cd"

for dep in \
  "$ROOT/deploy/k8s/gateway/deployment.yaml" \
  "$ROOT/deploy/k8s/llm-gateway/deployment.yaml" \
  "$ROOT/deploy/k8s/control-admin/deployment.yaml" \
  "$ROOT/deploy/k8s/control-resolve/deployment.yaml" \
  "$ROOT/deploy/k8s/egress-proxy/deployment.yaml" \
  "$ROOT/deploy/k8s/admin-ui/deployment.yaml" \
  "$ROOT/deploy/k8s/nats-rpc-bridge/deployment.yaml" \
  "$ROOT/deploy/k8s/nats-task-bridge/deployment.yaml" \
  "$ROOT/deploy/k8s/memory-capture/deployment.yaml" \
  "$ROOT/deploy/k8s/memory-recall/deployment.yaml" \
  "$ROOT/deploy/k8s/compliance-erase/deployment.yaml" \
  "$ROOT/deploy/k8s/auth/deployment.yaml" \
  "$ROOT/deploy/k8s/memory-ttl/cronjob.yaml"
do
  grep -q "ghcr.io/${GHCR_OWNER}/aura-" "$dep" \
    || fail "$(basename "$(dirname "$dep")")/$(basename "$dep") must pin ghcr.io/${GHCR_OWNER}/aura-*"
  grep -q 'sha-' "$dep" || fail "$(basename "$(dirname "$dep")") must use sha-<short> tag"
  grep -q 'imagePullSecrets' "$dep" || fail "$(basename "$(dirname "$dep")") must set imagePullSecrets"
  grep -q "$GHCR_PULL_SECRET" "$dep" || fail "$(basename "$(dirname "$dep")") must reference ${GHCR_PULL_SECRET}"
  grep -q ':local' "$dep" && fail "$(basename "$(dirname "$dep")") must not use :local after cutover"
done

# Function archives follow the cluster's node architecture (the committed zip is amd64 = production).
[[ "$(platform_for_arch amd64)" == linux/amd64 && "$(platform_for_arch x86_64)" == linux/amd64 ]] \
  || fail "platform_for_arch must map amd64/x86_64 → linux/amd64"
[[ "$(platform_for_arch arm64)" == linux/arm64 && "$(platform_for_arch aarch64)" == linux/arm64 ]] \
  || fail "platform_for_arch must map arm64/aarch64 → linux/arm64"
platform_for_arch riscv64 >/dev/null 2>&1 && fail "platform_for_arch must reject unknown architectures"
grep -q 'AURA_ARCHIVE_OUT' "$ROOT/deploy/scripts/build-agent-invoke-python-archive.sh" \
  || fail "python archive build must honor AURA_ARCHIVE_OUT (temp output for non-default platforms)"
grep -q 'cluster_target_platform' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" \
  || fail "apply-ghcr-pin must pick the agent-invoke-py archive by node architecture"

ok "ghcr-images policy + workflow + GHCR lab pin"
echo "check-ghcr-images: PASS"
