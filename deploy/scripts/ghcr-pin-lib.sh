# Shared GHCR pin helpers for apply/check/deploy.
# shellcheck shell=bash

GHCR_OWNER="${GHCR_OWNER:-didim-app-team}"
GHCR_PULL_SECRET="${GHCR_PULL_SECRET:-ghcr-pull}"
AURA_NS="${AURA_NS:-aura}"

# local image leaf → GHCR package name (images.yml matrix.name)
# aura/gateway:local → aura-gateway
ghcr_package_for_local() {
  case "$1" in
    gateway) echo aura-gateway ;;
    llm-gateway) echo aura-llm-gateway ;;
    nats-rpc-bridge) echo aura-nats-rpc-bridge ;;
    nats-task-bridge) echo aura-nats-task-bridge ;;
    control-admin) echo aura-control-admin ;;
    control-resolve) echo aura-control-resolve ;;
    egress-proxy) echo aura-egress-proxy ;;
    admin-ui) echo aura-admin-ui ;;
    memory-capture) echo aura-memory-capture ;;
    memory-recall) echo aura-memory-recall ;;
    memory-batch) echo aura-memory-batch ;;
    compliance-erase) echo aura-compliance-erase ;;
    auth) echo aura-auth ;;
    otlp-ingester) echo aura-otlp-ingester ;;
    eval-job) echo aura-eval-job ;;
    *) return 1 ;;
  esac
}

ghcr_image() {
  local pkg="$1" tag="$2"
  echo "ghcr.io/${GHCR_OWNER}/${pkg}:${tag}"
}

# Accept full git sha, sha-<short>, or bare short hex → sha-<7>
normalize_image_tag() {
  local raw="${1:-}"
  raw="${raw#refs/heads/}"
  raw="${raw#refs/tags/}"
  if [[ "$raw" =~ ^sha-([0-9a-fA-F]{7,})$ ]]; then
    echo "sha-${BASH_REMATCH[1]:0:7}" | tr 'A-F' 'a-f'
    return 0
  fi
  if [[ "$raw" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
    local short="${raw:0:7}"
    echo "sha-$(echo "$short" | tr 'A-F' 'a-f')"
    return 0
  fi
  echo "invalid image_tag: $1 (want git sha or sha-<short>)" >&2
  return 1
}

# Workloads: kind|name|container|local-leaf
ghcr_workload_rows() {
  cat <<'EOF'
deploy|aura-gateway|gateway|gateway
deploy|aura-llm-gateway|llm-gateway|llm-gateway
deploy|aura-nats-rpc-bridge|bridge|nats-rpc-bridge
deploy|aura-nats-task-bridge|bridge|nats-task-bridge
deploy|aura-control-admin|control-admin|control-admin
deploy|aura-control-resolve|resolve|control-resolve
deploy|aura-egress-proxy|proxy|egress-proxy
deploy|aura-admin-ui|admin-ui|admin-ui
deploy|aura-memory-capture|worker|memory-capture
deploy|aura-memory-recall|recall|memory-recall
deploy|aura-compliance-erase|worker|compliance-erase
deploy|aura-auth|auth|auth
deploy|aura-otlp-ingester|ingester|otlp-ingester
cronjob|aura-memory-ttl-cron|ttl|memory-batch
cronjob|aura-memory-archive-cron|archive|memory-batch
cronjob|aura-memory-object-gc-cron|object-gc|memory-batch
cronjob|aura-memory-embed-cron|embed|memory-batch
cronjob|aura-memory-consolidate-cron|consolidate|memory-batch
EOF
}

DEFAULT_GHCR_PIN_TAG="sha-0c08a52"

# Node architecture → docker --platform. Vendored native wheels must match the nodes that run them.
platform_for_arch() {
  case "$1" in
    amd64|x86_64) echo linux/amd64 ;;
    arm64|aarch64) echo linux/arm64 ;;
    *) echo "unsupported node architecture: $1" >&2; return 1 ;;
  esac
}

# The platform of the cluster's nodes. AURA_TARGET_PLATFORM overrides; mixed-architecture clusters must set it.
cluster_target_platform() {
  if [[ -n "${AURA_TARGET_PLATFORM:-}" ]]; then echo "$AURA_TARGET_PLATFORM"; return 0; fi
  local arches count
  arches="$(kubectl get nodes -o jsonpath='{range .items[*]}{.status.nodeInfo.architecture}{"\n"}{end}' | sort -u)"
  count="$(grep -c . <<<"$arches" || true)"
  if [[ "$count" != 1 ]]; then
    echo "cannot pick one platform (node architectures: ${arches:-none}); set AURA_TARGET_PLATFORM" >&2
    return 1
  fi
  platform_for_arch "$arches"
}
