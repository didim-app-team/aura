#!/usr/bin/env bash
# Static gate: capture topic LTM contract + DDL + modules.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/memory-capture-topic-ltm.md"
DDL="$ROOT/deploy/sql/memory_topic_summaries.sql"
ARCH="$ROOT/ARCHITECTURE.md"
MEM="$ROOT/services/memory"
AGENTS="$ROOT/AGENTS.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DDL" ]] || fail "missing $DDL"
grep -q 'persist_capture_result' "$DOC" || fail "doc must name persist_capture_result"
grep -q 'memory_topic_summaries' "$DDL" || fail "DDL must create memory_topic_summaries"
grep -q 'FORCE ROW LEVEL SECURITY' "$DDL" || fail "DDL must FORCE RLS"
grep -q 'app.tenant_id' "$DDL" || fail "DDL must use app.tenant_id policy"
grep -q 'memory_topic_summaries' "$ARCH" || fail "ARCHITECTURE must mention memory_topic_summaries"
grep -q 'memory-capture-topic-ltm.md' "$AGENTS" || fail "AGENTS.md must list topic LTM doc"

[[ -f "$MEM/src/persist.rs" ]] || fail "missing persist.rs"
[[ -f "$MEM/src/topic_summaries.rs" ]] || fail "missing topic_summaries.rs"
grep -q 'persist_capture_result' "$MEM/src/persist.rs" || fail "persist.rs must export persist_capture_result"
grep -q 'route_and_summarize' "$MEM/src/capture.rs" || fail "capture.rs must route_and_summarize"
if grep -q 'INSERT INTO' "$MEM/src/capture.rs"; then
  fail "capture.rs must not inline SQL"
fi

(cd "$ROOT" && cargo test -p aura-memory --lib persist --offline) || fail "persist tests failed"
(cd "$ROOT" && cargo test -p aura-memory --lib capture --offline) || fail "capture tests failed"
(cd "$ROOT" && cargo test -p aura-memory --lib topic_summaries --offline) || fail "topic_summaries tests failed"

ok "capture topic LTM docs+DDL+modules"
echo "check-memory-topic-ltm: PASS"
