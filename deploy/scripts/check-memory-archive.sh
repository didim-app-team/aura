#!/usr/bin/env bash
# M4 static gate: archive docs + code + CronJob. Behaviour: smoke-memory-lifecycle.sh (live).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/memory-archive.md"
OBJ="$ROOT/deploy/docs/object-store-content-ref.md"
TTL="$ROOT/deploy/docs/memory-ttl-drop.md"
HANDLERS="$ROOT/services/memory/src/handlers.rs"
K8S_DIR="$ROOT/deploy/k8s/memory-archive"
DESIGN="$ROOT/services/memory/DESIGN.md"
ROADMAP="$ROOT/ROADMAP.md"
ARCH="$ROOT/ARCHITECTURE.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$HANDLERS" ]] || fail "missing handlers.rs"
[[ -d "$K8S_DIR" ]] || fail "missing $K8S_DIR"

grep -q 'aura.tasks.memory.archive' "$DOC" || fail "doc must name archive task"
grep -Eqi 'Parquet|parquet' "$DOC" || fail "doc must require Parquet"
grep -Eq 'DROP' "$DOC" || fail "doc must require DROP"
grep -Eq 'archive/episodic|archive/' "$DOC" || fail "doc must use archive/ prefix"
grep -Eqi 'needs_archive' "$TTL" || fail "ttl-drop doc must keep needs_archive handoff"
grep -Eq 'archive/episodic|archive/' "$OBJ" || fail "object-store doc must define archive/ prefix"
grep -q 'handle_archive_request' "$HANDLERS" || fail "handlers.rs must include handle_archive_request"
if grep -q 'stub' <<<"$(sed -n '/pub fn handle_archive_request/,/^}/p' "$HANDLERS")"; then
  fail "handle_archive_request must not be a stub"
fi
grep -q 'memory_archive_files.sql' "$ROOT/deploy/scripts/apply-memory-ddl.sh" || fail "archive DDL must be applied"
grep -q "interval '24 months'" "$ROOT/services/memory/src/recall.rs" || fail "episodic recall must apply the 24-month hot window"
grep -q 'k8s/memory-archive' "$ROOT/deploy/scripts/apply-ghcr-pin.sh" || fail "apply-ghcr-pin must apply the archive manifest (NATS_URL)"
grep -Eq 'aura\.tasks\.memory\.archive' "$ARCH" || fail "ARCHITECTURE must name archive task"
grep -Eq '\[[ x]\].*aura\.tasks\.memory\.archive' "$ROADMAP" || fail "ROADMAP must track M4 archive"

grep -q 'memory_archive_subjects' "$ROOT/deploy/sql/compliance_erase.sql" || fail "erase must find people who are only in the archive"
grep -q 'check_stored(' <<<"$(sed -n '/^fn finish_partition/,/^}/p' "$ROOT/services/memory/src/archive.rs")" || fail "S3 must be checked again before the DROP"
(cd "$ROOT" && cargo test -p aura-memory --lib archive --offline) || fail "archive tests failed"

CJ="$K8S_DIR/cronjob.yaml"
[[ -f "$CJ" ]] || fail "missing cronjob.yaml"
[[ ! -f "$K8S_DIR/deployment.yaml" ]] || fail "batch Deployment must be removed (CronJob-only)"
grep -q '/aura-memory-archive' "$CJ" || fail "cronjob must run /aura-memory-archive"
grep -Eq 'aura[/-]memory-batch' "$CJ" || fail "image aura/memory-batch"
grep -q 'name: NATS_URL' "$CJ" || fail "cronjob must publish archive events (NATS_URL)"

ok "memory archive docs + CronJob one-shot"
echo "check-memory-archive: PASS"
