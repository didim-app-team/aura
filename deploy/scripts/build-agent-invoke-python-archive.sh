#!/usr/bin/env bash
# Build Fission deployment archive for agent_invoke python (M3.6).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/services/agent-invoke/python"
OUT_DIR="$ROOT/deploy/k8s/agent-invoke-py"
OUT="$OUT_DIR/archive.zip"
# Match deploy/k8s/runtime-envs python-fastapi-env (Alpine musl · CPython 3.13).
ENV_IMG="${AURA_PYTHON_ENV_IMAGE:-ghcr.io/fission/python-fastapi-env:1.35.0}"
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
# LLM egress client (archive layout: llm_gateway_client.py next to llm_gateway_model.py)
cp "$ROOT/services/llm-gateway/clients/client.py" "$STAGE/llm_gateway_client.py"
cp "$ROOT/services/object-store/get_object.py" "$STAGE/"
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
      docker run --rm \
        -v "$STAGE:/stage" \
        --entrypoint sh \
        "$ENV_IMG" \
        -c 'pip install --no-cache-dir -r /stage/requirements.txt -t /stage >/dev/null && find /stage -type d -name __pycache__ -prune -exec rm -rf {} + 2>/dev/null; true'
      [[ -d langchain_core || -d langchain ]] \
        || { echo "FAIL: full pip install missing langchain_core" >&2; exit 1; }
    elif [[ "$DEPS" == "nats" ]]; then
      docker run --rm \
        -v "$STAGE:/stage" \
        --entrypoint sh \
        "$ENV_IMG" \
        -c 'pip install --no-cache-dir "nats-py>=2.16,<3" -t /stage >/dev/null'
    else
      echo "FAIL: BUILD_INSTALL_DEPS must be full|nats|0 (got $DEPS)" >&2
      exit 1
    fi
  fi
  rm -f "$OUT"
  zip -qr "$OUT" .
)
echo "OK: wrote $OUT ($(wc -c <"$OUT") bytes)"
