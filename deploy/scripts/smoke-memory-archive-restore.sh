#!/usr/bin/env bash
# Lab smoke: archive files are complete. Archives a month from one throwaway database to a throwaway
# RustFS, loads the files into a second empty database, and compares every column of every row.
# Never touches the product database or object store. Everything it creates is removed on exit.
# Usage: bash deploy/scripts/smoke-memory-archive-restore.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
PORT="${SMOKE_PG_PORT:-15434}"
S3_PORT="${SMOKE_S3_PORT:-15490}"
DBS=("aura_verify_src_$$" "aura_verify_dst_$$")
# shellcheck source=throwaway-db-lib.sh
source "$ROOT/deploy/scripts/throwaway-db-lib.sh"
command -v curl >/dev/null 2>&1 || fail "need curl"
S3_POD="aura-verify-s3-$$"
S3_PF=""
cleanup_extra() {
  [[ -z "$S3_PF" ]] || kill "$S3_PF" 2>/dev/null || true
  kubectl -n "$NS" delete pod "$S3_POD" --ignore-not-found --wait=false >/dev/null 2>&1 || true
}
throwaway_up

echo "== throwaway object store =="
# The version the product runs.
IMAGE="$(grep -ohE 'rustfs/rustfs:[^ "]+' "$ROOT"/deploy/k8s/rustfs/*.yaml | sed -n 1p)"
[[ -n "$IMAGE" ]] || fail "rustfs image not found"
export AURA_S3_ENDPOINT="http://localhost:$S3_PORT" AURA_S3_REGION=us-east-1 \
  ACCESS_KEY_ID=verify ACCESS_SECRET_KEY="verify-$$-$RANDOM$RANDOM"
kubectl -n "$NS" run "$S3_POD" --restart=Never --image="$IMAGE" \
  --env="RUSTFS_ACCESS_KEY=$ACCESS_KEY_ID" --env="RUSTFS_SECRET_KEY=$ACCESS_SECRET_KEY" -- /data >/dev/null
kubectl -n "$NS" wait --for=condition=Ready "pod/$S3_POD" --timeout=90s >/dev/null
kubectl -n "$NS" port-forward "pod/$S3_POD" "${S3_PORT}:9000" >/dev/null 2>&1 &
S3_PF=$!
wait_port "$S3_PORT"
for _ in $(seq 1 20); do
  curl -fsS -o /dev/null -X PUT --aws-sigv4 "aws:amz:us-east-1:s3" --user "$ACCESS_KEY_ID:$ACCESS_SECRET_KEY" \
    "$AURA_S3_ENDPOINT/aura-content" 2>/dev/null && READY=1 && break
  sleep 1
done
[[ -n "${READY:-}" ]] || fail "cannot create the bucket"

echo "== archive → restore → compare =="
(cd "$ROOT" && AURA_RESTORE_DATABASE_NAME="${DBS[1]}" \
  cargo test -p aura-memory --test archive_restore_live -- --ignored --test-threads=1)
echo "smoke-memory-archive-restore: PASS"
