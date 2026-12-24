#!/usr/bin/env bash
# Build Fission source archive for mcp_invoke (nodejs · M3.5/M3.6 layout).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/services/mcp-invoke/nodejs"
OUT="$ROOT/deploy/k8s/mcp-invoke/archive.zip"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp "$SRC/handler.js" "$STAGE/"
cp "$SRC/streamable-http.js" "$STAGE/"
cp "$SRC/factory.js" "$STAGE/"
cp "$SRC/bundle-factory.js" "$STAGE/"
cp "$ROOT/services/hitl/approval.js" "$STAGE/hitl-approval.js"
cp "$ROOT/services/object-store/get-object.js" "$STAGE/"
cp "$ROOT/services/nats-tls/nats-tls.js" "$STAGE/"
# Span exporter (agent-observability-phoenix.md §2): trace.js → attributes.js → mask.js
cp "$ROOT/services/otel/trace.js" "$ROOT/services/otel/attributes.js" "$ROOT/services/otel/mask.js" "$STAGE/"
cp "$ROOT/services/object-store/bundle-cache.js" "$STAGE/"
cp "$ROOT/services/object-store/bundle-zip.js" "$STAGE/"
# Secret materialize + bundle input selection (bundle-inputs-user-secrets.md §4.2).
cp "$ROOT/services/secrets-resolver/resolve-secrets.js" "$STAGE/"
cp "$ROOT/services/secrets-resolver/select-inputs.js" "$STAGE/"
cp "$SRC/package.json" "$STAGE/"
# Fission entry: default export is handler (RPC path via x-aura-rpc / body).
cat >"$STAGE/index.js" <<'JS'
'use strict';
module.exports = require('./handler');
JS
# Ensure package main points at index for specialize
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
  INCLUDE_NM=0
  # Default 1: without `nats` a refused call (hitl-approval.md §6) cannot be reported. 0 = sources only (tests).
  if [[ "${BUILD_INSTALL_DEPS:-1}" == "1" ]]; then
    [[ -f package.json ]] || { echo "FAIL: BUILD_INSTALL_DEPS=1 needs package.json" >&2; exit 1; }
    command -v npm >/dev/null 2>&1 \
      || { echo "FAIL: npm required (BUILD_INSTALL_DEPS=1). Add node to PATH (e.g. \$HOME/.local/bin) or build via node:22-alpine" >&2; exit 1; }
    npm install --omit=dev --no-audit --no-fund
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
cp "$OUT" "$ROOT/deploy/k8s/mcp-invoke-rpc/archive.zip"
echo "OK: wrote $OUT and mcp-invoke-rpc/archive.zip"
