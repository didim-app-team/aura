#!/usr/bin/env bash
# Build Fission deployment archive for mcp_invoke python (M3.6).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/services/mcp-invoke/python"
OUT="$ROOT/deploy/k8s/mcp-invoke-py/archive.zip"
# Match deploy/k8s/runtime-envs python-fastapi-env (Alpine musl · CPython 3.13).
ENV_IMG="${AURA_PYTHON_ENV_IMAGE:-ghcr.io/fission/python-fastapi-env:1.35.0}"
# Wheel arch must match cluster nodes, not the build host.
TARGET_PLATFORM="${AURA_TARGET_PLATFORM:-linux/amd64}"
mkdir -p "$ROOT/deploy/k8s/mcp-invoke-py" "$ROOT/deploy/k8s/mcp-invoke-rpc-py"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp "$SRC/handler.py" "$STAGE/"
cp "$SRC/factory.py" "$STAGE/"
cp "$SRC/nats_deps.py" "$STAGE/"
cp "$ROOT/services/hitl/hitl_approval.py" "$STAGE/"
cp "$ROOT/services/object-store/get_object.py" "$STAGE/"
cp "$ROOT/services/nats-tls/nats_tls.py" "$STAGE/"
# Span exporter (agent-observability-phoenix.md §2)
cp "$ROOT/services/otel/python/aura_otel.py" "$ROOT/services/otel/python/aura_otel_trace.py" "$STAGE/"
cp "$ROOT/services/object-store/bundle_cache.py" "$STAGE/"
cp "$ROOT/services/object-store/bundle_zip.py" "$STAGE/"
cp "$ROOT/services/secrets-resolver/resolve_secrets.py" "$STAGE/"
cp "$ROOT/services/secrets-resolver/select_inputs.py" "$STAGE/"
cp "$SRC/requirements.txt" "$STAGE/" 2>/dev/null || true
(
  cd "$STAGE"
  # Default: vendor requirements.txt (nats-py) — without it handler silently skips
  # resolve and every call fails with mcp_backend_missing. 0 = sources only (tests).
  # Wheels come from the runtime image on the cluster's platform, never host pip.
  DEPS="${BUILD_INSTALL_DEPS:-1}"
  if [[ "$DEPS" != "0" ]]; then
    [[ -f requirements.txt ]] || { echo "FAIL: BUILD_INSTALL_DEPS=$DEPS needs requirements.txt" >&2; exit 1; }
    command -v docker >/dev/null 2>&1 \
      || { echo "FAIL: docker required (BUILD_INSTALL_DEPS=$DEPS) to vendor musl wheels via $ENV_IMG" >&2; exit 1; }
    docker run --rm --platform "$TARGET_PLATFORM" --user "$(id -u):$(id -g)" -e HOME=/tmp \
      -v "$STAGE:/stage" \
      --entrypoint sh \
      "$ENV_IMG" \
      -c 'pip install --no-cache-dir -r /stage/requirements.txt -t /stage >/dev/null && find /stage -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null; true'
    [[ -d nats ]] || { echo "FAIL: pip install missing nats (nats-py)" >&2; exit 1; }
    [[ -d cryptography ]] || { echo "FAIL: pip install missing cryptography" >&2; exit 1; }
    case "$TARGET_PLATFORM" in
      linux/amd64) WANT_ARCH=x86_64 ;;
      linux/arm64) WANT_ARCH=aarch64 ;;
      *) echo "FAIL: unsupported AURA_TARGET_PLATFORM=$TARGET_PLATFORM" >&2; exit 1 ;;
    esac
    BAD="$(find . -name '*-linux-musl*.so' ! -name "*-${WANT_ARCH}-linux-musl*.so" | sed -n 1,5p)"
    [[ -z "$BAD" ]] || { echo "FAIL: native wheels not $WANT_ARCH:" >&2; echo "$BAD" >&2; exit 1; }
  fi
  rm -f "$OUT"
  zip -qr "$OUT" .
)
cp "$OUT" "$ROOT/deploy/k8s/mcp-invoke-rpc-py/archive.zip"
echo "OK: wrote $OUT and mcp-invoke-rpc-py/archive.zip"
