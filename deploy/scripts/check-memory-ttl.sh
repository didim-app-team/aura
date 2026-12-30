#!/usr/bin/env bash
# M1+M4 gate: TTL policy + CronJob one-shot (no always-on Deployment).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
POLICY="$ROOT/deploy/docs/memory-ttl-policy.md"
DOC="$ROOT/deploy/docs/memory-ttl-drop.md"
HANDLERS="$ROOT/services/memory/src/handlers.rs"
TTL_RS="$ROOT/services/memory/src/ttl.rs"
ENSURE_SQL="$ROOT/deploy/sql/memory_partitions_ensure.sql"
K8S_DIR="$ROOT/deploy/k8s/memory-ttl"
DESIGN="$ROOT/services/memory/DESIGN.md"
ROADMAP="$ROOT/ROADMAP.md"
ARCH="$ROOT/ARCHITECTURE.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$POLICY" ]] || fail "missing $POLICY"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$HANDLERS" ]] || fail "missing handlers.rs"
[[ -d "$K8S_DIR" ]] || fail "missing $K8S_DIR"

grep -q "14일\|14 days\|interval '14 days'" "$POLICY" || fail "policy must fix short_term hot = 14 days"
grep -q "24개월\|24 months\|interval '24 months'" "$POLICY" || fail "policy must fix episodic hot = 24 months"
grep -q "12개월\|12 months\|interval '12 months'" "$POLICY" || fail "policy must fix audit hot = 12 months"
grep -q 'aura.tasks.memory.ttl' "$POLICY" || fail "policy must name aura.tasks.memory.ttl"
grep -qi 'DROP' "$POLICY" || fail "policy must state partition DROP"

grep -q 'handle_ttl_request' "$HANDLERS" || fail "handlers.rs must include handle_ttl_request"
grep -q 'SHORT_TERM_HOT_DAYS: i64 = 14;' "$TTL_RS" || fail "ttl.rs short_term hot window must be 14 days"
grep -q 'CHECKPOINT_HOT_DAYS: i64 = 14;' "$ROOT/services/memory/src/checkpoint_ttl.rs" || fail "checkpoint hot window must be 14 days"
grep -q 'LEDGER_HOT_DAYS: i64 = 97;' "$ROOT/services/memory/src/checkpoint_ttl.rs" || fail "ledger hot window must be 97 days"
grep -q 'run_checkpoint_ttl' "$HANDLERS" || fail "handle_ttl_request must expire checkpoints"
grep -q 'agent_checkpoint_retention.sql' "$ROOT/deploy/scripts/apply-memory-ddl.sh" || fail "DDL ensure must include checkpoint retention"
grep -q 'AUDIT_HOT_MONTHS: u32 = 12;' "$TTL_RS" || fail "ttl.rs audit hot window must be 12 months"
grep -q 'EPISODIC_HOT_MONTHS: u32 = 24;' "$TTL_RS" || fail "ttl.rs episodic hot window must be 24 months"
grep -q "hi + interval '14 days'" "$ENSURE_SQL" || fail "partition ensure must not recreate expired short_term months"
grep -q "interval '14 days'" "$ROOT/services/memory/src/recall.rs" || fail "short_term recall must apply the 14-day hot window"
grep -q 'k8s/memory-ttl' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" || fail "apply-ghcr-pin must apply the ttl manifest (NATS_URL)"
if grep -q 'stub' <<<"$(sed -n '/pub fn handle_ttl_request/,/^}/p' "$HANDLERS")"; then
  fail "handle_ttl_request must not be a stub"
fi
grep -Eq 'memory-ttl-drop\.md|aura\.tasks\.memory\.ttl' "$DESIGN" || fail "DESIGN must cover ttl"
grep -Eq 'memory-ttl-policy\.md' "$ARCH" || fail "ARCHITECTURE must link memory-ttl-policy.md"
grep -Eq '\[[ x]\].*aura\.tasks\.memory\.ttl' "$ROADMAP" || fail "ROADMAP must track M4 ttl"

(cd "$ROOT" && cargo test -p aura-memory --lib ttl --offline) || fail "ttl tests failed"

CJ="$K8S_DIR/cronjob.yaml"
[[ -f "$CJ" ]] || fail "missing cronjob.yaml"
[[ ! -f "$K8S_DIR/deployment.yaml" ]] || fail "batch Deployment must be removed (CronJob-only)"
grep -Eq 'aura[/-]memory-batch' "$CJ" || fail "cronjob image aura/memory-batch"
grep -q 'name: NATS_URL' "$CJ" || fail "cronjob must publish ttl events (NATS_URL)"
grep -q '/aura-memory-ttl' "$CJ" || fail "cronjob must run /aura-memory-ttl"
grep -q 'cronjob.yaml' "$K8S_DIR/kustomization.yaml" || fail "kustomization must list cronjob"

ok "memory ttl policy + CronJob one-shot"
echo "check-memory-ttl: PASS"
