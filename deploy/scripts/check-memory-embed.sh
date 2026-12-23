#!/usr/bin/env bash
# Gate: embed Rust module owns memory_embeddings UPSERT; hourly CronJob, no standalone Deployment.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LIB="$ROOT/services/memory/src/lib.rs"
HANDLERS="$ROOT/services/memory/src/handlers.rs"
EMBED="$ROOT/services/memory/src/embed.rs"
CAPTURE="$ROOT/services/memory/src/capture.rs"
APPLY="$ROOT/deploy/scripts/apply-product.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$LIB" ]] || fail "missing memory lib.rs"
[[ -f "$HANDLERS" ]] || fail "missing handlers.rs"
[[ -f "$EMBED" ]] || fail "missing embed.rs"
grep -q 'should_skip_embed' "$LIB" || fail "should_skip_embed required"
grep -q 'handle_embed_request' "$HANDLERS" || fail "handle_embed_request required"
grep -q 'INSERT INTO memory_embeddings' "$EMBED" || fail "embed.rs must INSERT INTO memory_embeddings"
grep -q 'ON CONFLICT (item_id, model_key)' "$EMBED" || fail "idempotent ON CONFLICT (item_id, model_key) required"
grep -q '::halfvec' "$EMBED" || fail "halfvec cast required"
grep -q "set_config('app.tenant_id'" "$EMBED" || grep -q 'with_tenant_tx' "$EMBED" \
  || fail "embed must use tenant GUC is_local=true via with_tenant_tx"
if grep -Eq 'INSERT INTO memory_embeddings|set_config' "$CAPTURE"; then
  fail "capture.rs must not inline embed SQL (embed module boundary)"
fi
if grep -Eq "accepted_stub|/\\*.*stub.*\\*/ SELECT" "$EMBED"; then
  fail "embed stub SELECT / accepted_stub forbidden"
fi
if grep -Eq 'accepted_stub' "$HANDLERS"; then
  # recall/consolidate may still stub; embed path must not
  if grep -q 'accepted_stub' <<<"$(grep -n 'handle_embed_request' -A80 "$HANDLERS")"; then
    fail "handle_embed_request must not return accepted_stub"
  fi
fi

if grep -Eq '^\s*memory-embed\s*$' "$APPLY"; then
  fail "apply-product must not deploy memory-embed"
fi
[[ ! -d "$ROOT/deploy/k8s/memory-embed" ]] || fail "deploy/k8s/memory-embed must be removed"

CJ="$ROOT/deploy/k8s/memory-embed-job/cronjob.yaml"
grep -q '/aura-memory-embed"' "$CJ" || fail "cronjob must run /aura-memory-embed"
grep -q 'AURA_LLM_GATEWAY_URL' "$CJ" || fail "embeddings go through the LLM Gateway only"
grep -q 'release/aura-memory-embed ' "$ROOT/services/memory/Dockerfile.batch" || fail "batch image must contain aura-memory-embed"
grep -q 'deploy/k8s/memory-embed-job' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" || fail "CD must apply the embed CronJob"
grep -q 'embed_captured' "$CAPTURE" || fail "capture must embed what it saved"

(cd "$ROOT" && cargo test -p aura-memory --lib --offline) || fail "aura-memory lib tests failed"

ok "embed UPSERT module; Deployment retired"
echo "check-memory-embed: PASS"
