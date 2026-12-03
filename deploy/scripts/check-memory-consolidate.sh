#!/usr/bin/env bash
# M4 static gate: consolidate type-promotion + soft_close/insert_promoted SQL + CronJob.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/memory-consolidate-promotion.md"
DESIGN="$ROOT/services/memory/DESIGN.md"
PROMOTE_RS="$ROOT/services/memory/src/promote.rs"
HANDLERS="$ROOT/services/memory/src/handlers.rs"
K8S_DIR="$ROOT/deploy/k8s/memory-consolidate"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$PROMOTE_RS" ]] || fail "missing $PROMOTE_RS"
[[ -d "$K8S_DIR" ]] || fail "missing $K8S_DIR"

grep -q 'aura.tasks.memory.consolidate' "$DOC" || fail "doc must name aura.tasks.memory.consolidate"
grep -Eqi 'similarity_only|유사도' "$DOC" || fail "doc must forbid similarity-only promotion"
grep -Eqi 'soft_close|valid_until' "$DOC" || fail "doc must describe soft_close / valid_until"
grep -Eqi 'insert_promoted|supersedes_id|INSERT' "$DOC" || fail "doc must describe insert_promoted / supersedes_id"
grep -Eq 'memory-consolidate-promotion\.md' "$ARCH" \
  || fail "ARCHITECTURE must link deploy/docs/memory-consolidate-promotion.md"
grep -q 'aura.tasks.memory.consolidate' "$DESIGN" || fail "DESIGN must name consolidate task"

grep -q 'similarity_only_forbidden' "$PROMOTE_RS" || fail "promote.rs must reject similarity_only"
grep -q 'short_term->episodic' "$PROMOTE_RS" || fail "promote.rs must allow short_term->episodic"
grep -q 'SOFT_CLOSE_SQL' "$PROMOTE_RS" || fail "promote.rs must define SOFT_CLOSE_SQL"
grep -q 'INSERT_PROMOTED_SQL' "$PROMOTE_RS" || fail "promote.rs must define INSERT_PROMOTED_SQL"
grep -q 'promote_once' "$PROMOTE_RS" || fail "promote.rs must expose promote_once"
grep -q 'valid_until = now()' "$PROMOTE_RS" || fail "soft_close must set valid_until"
grep -q 'supersedes_id' "$PROMOTE_RS" || fail "insert_promoted must set supersedes_id"
if grep -Eqi '(SET|,)[[:space:]]*memory_type[[:space:]]*=' "$PROMOTE_RS"; then
  fail "in-place UPDATE memory_type forbidden"
fi
if grep -Eq "accepted_stub|/\\*.*stub.*\\*/ SELECT" "$PROMOTE_RS"; then
  fail "promote stub SELECT / accepted_stub forbidden"
fi
if grep -n 'handle_consolidate_request' -A40 "$HANDLERS" | grep -q 'accepted_stub'; then
  fail "handle_consolidate_request must not return accepted_stub"
fi
grep -q 'promote_once' "$HANDLERS" || fail "handlers must call promote_once"

(cd "$ROOT" && cargo test -p aura-memory --lib promote --offline -- --nocapture) \
  || fail "aura-memory promote tests failed"

CJ="$K8S_DIR/cronjob.yaml"
KUST="$K8S_DIR/kustomization.yaml"
[[ -f "$CJ" ]] || fail "missing cronjob.yaml"
[[ ! -f "$K8S_DIR/deployment.yaml" ]] || fail "batch Deployment must be removed (CronJob-only)"
grep -q 'aura/memory-batch' "$CJ" || fail "cronjob image aura/memory-batch"
grep -q '/aura-memory-consolidate' "$CJ" || fail "cronjob must run /aura-memory-consolidate"
if grep -qE 'function\.yaml|mqt\.yaml|package\.yaml' "$KUST"; then
  fail "kustomization must not list Fission resources"
fi

# ROADMAP checkbox for real PG promote should be closed when SQL lands
if grep -qE 'consolidate \*\*실 PG 승격 쓰기\*\*.*미완' "$ROADMAP"; then
  fail "ROADMAP must mark consolidate 실 PG 승격 쓰기 done"
fi

ok "consolidate soft_close+insert_promoted SQL + CronJob one-shot"
echo "check-memory-consolidate: PASS"
