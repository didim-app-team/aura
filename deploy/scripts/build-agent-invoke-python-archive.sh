#!/usr/bin/env bash
# Build Fission deployment archive for agent_invoke python (M3.6).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/services/agent-invoke/python"
OUT_DIR="$ROOT/deploy/k8s/agent-invoke-py"
# AURA_ARCHIVE_OUT: write elsewhere (apply-ghcr-pin builds a node-arch copy without touching the committed amd64 zip).
OUT="${AURA_ARCHIVE_OUT:-$OUT_DIR/archive.zip}"
# Match deploy/k8s/runtime-envs python-fastapi-env (Alpine musl · CPython 3.13).
ENV_IMG="${AURA_PYTHON_ENV_IMAGE:-ghcr.io/fission/python-fastapi-env:1.35.0}"
# Wheel arch must match cluster nodes, not the build host (arm64 Mac → aarch64 .so → ImportError on x86_64).
TARGET_PLATFORM="${AURA_TARGET_PLATFORM:-linux/amd64}"
mkdir -p "$OUT_DIR"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp "$SRC/handler.py" "$STAGE/"
cp "$SRC/nats_deps.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/run_turn.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/bundle_turn.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/llm_gateway_model.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/run_control.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/a2ui.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/ag_ui_emit.py" "$STAGE/" 2>/dev/null || true
cp "$SRC/transcript_parts.py" "$STAGE/"
cp "$SRC/attachments.py" "$STAGE/"
cp "$SRC/tool_gate.py" "$SRC/turn_time.py" "$SRC/run_errors.py" "$STAGE/"
cp "$ROOT/services/hitl/hitl_approval.py" "$STAGE/"
cp "$SRC/a2a_client.py" "$STAGE/"
cp "$SRC/checkpoints.py" "$STAGE/"
cp "$ROOT/services/secrets-resolver/resolve_secrets.py" "$STAGE/"
# LLM egress client (archive layout: llm_gateway_client.py next to llm_gateway_model.py)
cp "$ROOT/services/llm-gateway/clients/client.py" "$STAGE/llm_gateway_client.py"
cp "$ROOT/services/object-store/get_object.py" "$STAGE/"
cp "$ROOT/services/transit/transit.py" "$STAGE/"
cp "$ROOT/services/nats-tls/nats_tls.py" "$STAGE/"
# Span exporter (agent-observability-phoenix.md §2)
cp "$ROOT/services/otel/python/aura_otel.py" "$ROOT/services/otel/python/aura_otel_trace.py" "$STAGE/"
cp "$ROOT/services/object-store/bundle_cache.py" "$STAGE/"
cp "$ROOT/services/object-store/bundle_zip.py" "$STAGE/"
cp "$SRC/requirements.txt" "$STAGE/" 2>/dev/null || true
# Fission python-fastapi-env entry: handler.main(request) (Function package.functionName).
(
  cd "$STAGE"
  # Default: full requirements.txt (langchain*). `nats`=stream-only · 0=sources only.
  # Never pip -t on macOS host — native wheels break in Alpine env (Exec format / libgcc).
  # deps≠0 without docker → FAIL (never silently zip sources-only / host wheels).
  DEPS="${BUILD_INSTALL_DEPS:-full}"
  if [[ "$DEPS" != "0" ]]; then
    command -v docker >/dev/null 2>&1 \
      || { echo "FAIL: docker required (BUILD_INSTALL_DEPS=$DEPS) to vendor musl wheels via $ENV_IMG" >&2; exit 1; }
    if [[ "$DEPS" == "full" ]]; then
      [[ -f requirements.txt ]] || { echo "FAIL: BUILD_INSTALL_DEPS=full needs requirements.txt" >&2; exit 1; }
      docker run --rm --platform "$TARGET_PLATFORM" --user "$(id -u):$(id -g)" -e HOME=/tmp \
        -v "$STAGE:/stage" \
        --entrypoint sh \
        "$ENV_IMG" \
        -c 'pip install --no-cache-dir -r /stage/requirements.txt -t /stage >/dev/null && find /stage -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null; true'
      [[ -d langchain_core || -d langchain ]] \
        || { echo "FAIL: full pip install missing langchain_core" >&2; exit 1; }
    elif [[ "$DEPS" == "nats" ]]; then
      docker run --rm --platform "$TARGET_PLATFORM" --user "$(id -u):$(id -g)" -e HOME=/tmp \
        -v "$STAGE:/stage" \
        --entrypoint sh \
        "$ENV_IMG" \
        -c 'pip install --no-cache-dir "nats-py>=2.16,<3" -t /stage >/dev/null'
    else
      echo "FAIL: BUILD_INSTALL_DEPS must be full|nats|0 (got $DEPS)" >&2
      exit 1
    fi
  fi
  # Guard: every vendored native .so must match TARGET_PLATFORM's arch.
  case "$TARGET_PLATFORM" in
    linux/amd64) WANT_ARCH=x86_64 ;;
    linux/arm64) WANT_ARCH=aarch64 ;;
    *) echo "FAIL: unsupported AURA_TARGET_PLATFORM=$TARGET_PLATFORM" >&2; exit 1 ;;
  esac
  BAD="$(find . -name '*-linux-musl*.so' ! -name "*-${WANT_ARCH}-linux-musl*.so" | sed -n 1,5p)"
  [[ -z "$BAD" ]] || { echo "FAIL: native wheels not $WANT_ARCH:" >&2; echo "$BAD" >&2; exit 1; }
  rm -f "$OUT"
  zip -qr "$OUT" .
)
echo "OK: wrote $OUT ($(wc -c <"$OUT") bytes)"
