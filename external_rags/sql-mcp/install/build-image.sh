#!/usr/bin/env bash
# Optional fallback: build sql-mcp:local from upstream Dockerfile (not the lab default).
# Prefer Release binaries via apply-engine.sh + deployment.yaml.
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/.." && pwd)"
PIN="${SQL_MCP_GIT_PIN:-}"
IMAGE="${SQL_MCP_IMAGE:-sql-mcp:local}"
PLATFORM="${SQL_MCP_PLATFORM:-}"

echo "build-image: optional fallback — lab default is Release binary (apply-engine.sh)" >&2

if [[ -z "$PIN" ]]; then
  PIN="$(awk -F'`' '/Commit \(이 팩 핀\)/ {print $2; exit}' "$ROOT/docs/UPSTREAM.md")"
fi
if [[ -z "$PIN" ]]; then
  echo "could not read commit pin from docs/UPSTREAM.md (or set SQL_MCP_GIT_PIN)" >&2
  exit 1
fi

if [[ -z "$PLATFORM" ]]; then
  case "$(uname -m)" in
    arm64|aarch64) PLATFORM=linux/arm64 ;;
    x86_64|amd64) PLATFORM=linux/amd64 ;;
    *)
      echo "unsupported host arch $(uname -m); set SQL_MCP_PLATFORM" >&2
      exit 1
      ;;
  esac
fi

WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/aura-sqlmcp-src.XXXXXX")"
cleanup() { rm -rf "$WORKDIR"; }
trap cleanup EXIT

echo "build-image: pin=$PIN platform=$PLATFORM image=$IMAGE"
curl -fsSL "https://github.com/yoosungung/sql-mcp/archive/${PIN}.tar.gz" \
  | tar -xz -C "$WORKDIR"
SRC="$(find "$WORKDIR" -maxdepth 1 -mindepth 1 -type d -name 'sql-mcp-*' | sed -n 1p)"
[[ -f "$SRC/deploy/Dockerfile" ]] || { echo "missing Dockerfile under $SRC (ls: $(ls -la "$WORKDIR"))" >&2; exit 1; }

docker build --platform "$PLATFORM" -t "$IMAGE" -f "$SRC/deploy/Dockerfile" "$SRC"
echo "build-image: OK $IMAGE ($(docker image inspect "$IMAGE" --format '{{.Id}}' | cut -c8-19)) platform=$PLATFORM"
