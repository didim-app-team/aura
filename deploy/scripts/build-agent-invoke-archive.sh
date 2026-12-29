#!/usr/bin/env bash
# Build Fission source archive for agent_invoke (nodejs · M3.5/M3.6 layout).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/services/agent-invoke/nodejs"
OUT_DIR="$ROOT/deploy/k8s/agent-invoke"
OUT="$OUT_DIR/archive.zip"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp "$SRC/handler.js" "$STAGE/"
cp "$SRC/run-turn-create-agent.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/bundle-turn.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/llm-gateway-model.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/checkpoints.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/nats-deps.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/run-control.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/a2ui.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/ag-ui-emit.js" "$STAGE/" 2>/dev/null || true
cp "$SRC/tool-frames.js" "$SRC/run-errors.js" "$STAGE/"
cp "$SRC/transcript-parts.js" "$STAGE/"
cp "$SRC/attachments.js" "$STAGE/"
cp "$SRC/tool-gate.js" "$SRC/turn-time.js" "$SRC/answer-sources.js" "$STAGE/"
cp "$ROOT/services/hitl/approval.js" "$STAGE/hitl-approval.js"
cp "$SRC/a2a-client.js" "$STAGE/"
cp "$ROOT/services/secrets-resolver/resolve-secrets.js" "$STAGE/"
cp "$ROOT/services/object-store/get-object.js" "$STAGE/"
cp "$ROOT/services/nats-tls/nats-tls.js" "$STAGE/"
# Span exporter (agent-observability-phoenix.md §2): trace.js → attributes.js → mask.js
cp "$ROOT/services/otel/trace.js" "$ROOT/services/otel/attributes.js" "$ROOT/services/otel/mask.js" "$STAGE/"
cp "$ROOT/services/object-store/bundle-cache.js" "$STAGE/"
cp "$ROOT/services/object-store/bundle-zip.js" "$STAGE/"
cp "$SRC/package.json" "$STAGE/"
# LLM egress client (relative require path rewritten in llm-gateway-model for archive: ./llm-gateway-client.js)
cp "$ROOT/services/llm-gateway/clients/client.js" "$STAGE/llm-gateway-client.js"
# Fission node-env entry (parity with mcp archive)
cat >"$STAGE/index.js" <<'JS'
'use strict';
module.exports = require('./handler');
JS
python3 - "$STAGE/package.json" <<'PY'
import json, pathlib, sys
p = pathlib.Path(sys.argv[1])
data = json.loads(p.read_text()) if p.exists() else {}
data["main"] = "index.js"
data["private"] = True
p.write_text(json.dumps(data, indent=2) + "\n")
PY

(
  cd "$STAGE"
  # Default: full package.json deps (langchain/zod/pg/nats). `nats`=stream-only · 0=sources only.
  # Package goes to storagesvc (URL), not CRD literal.
  # npm missing + deps≠0 → FAIL (never silently zip sources-only).
  DEPS="${BUILD_INSTALL_DEPS:-full}"
  INCLUDE_NM=0
  if [[ "$DEPS" != "0" ]]; then
    command -v npm >/dev/null 2>&1 \
      || { echo "FAIL: npm required (BUILD_INSTALL_DEPS=$DEPS). Add node to PATH (e.g. \$HOME/.local/bin) or: docker run --rm -v \"\$PWD:/src\" -w /src -e BUILD_INSTALL_DEPS=$DEPS node:22-alpine sh -c 'apk add --no-cache bash zip python3 && bash deploy/scripts/build-agent-invoke-archive.sh'" >&2; exit 1; }
    if [[ "$DEPS" == "nats" ]]; then
      mv package.json package.full.json
      printf '%s\n' '{"name":"aura-agent-invoke","private":true,"type":"commonjs","main":"index.js","dependencies":{"nats":"^2.29.0"}}' >package.json
      npm install --omit=dev --no-audit --no-fund
      mv package.full.json package.json
    else
      npm install --omit=dev --no-audit --no-fund
    fi
    # pdfjs-dist lists optional native canvas; text extraction does not use it.
    rm -rf node_modules/@napi-rs
    [[ -d node_modules ]] || { echo "FAIL: npm install produced no node_modules" >&2; exit 1; }
    INCLUDE_NM=1
  fi
  rm -f "$OUT"
  if [[ "$INCLUDE_NM" == "1" ]]; then
    zip -qr "$OUT" .
  else
    zip -qr "$OUT" . -x 'node_modules/*'
  fi
)
echo "OK: wrote $OUT ($(wc -c <"$OUT") bytes)"
