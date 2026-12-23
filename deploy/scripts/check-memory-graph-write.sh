#!/usr/bin/env bash
# M4 static gate: memory_nodes/edges INSERT + valid_until + entity extract path.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/memory-graph-write.md"
GRAPH_RS="$ROOT/services/memory/src/graph.rs"
HANDLERS="$ROOT/services/memory/src/handlers.rs"
LIB="$ROOT/services/memory/src/lib.rs"
DESIGN="$ROOT/services/memory/DESIGN.md"
ARCH="$ROOT/ARCHITECTURE.md"
ROADMAP="$ROOT/ROADMAP.md"
TRAVEL="$ROOT/deploy/docs/memory-graph-traversal.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$GRAPH_RS" ]] || fail "missing $GRAPH_RS"
[[ -f "$TRAVEL" ]] || fail "missing traversal doc"

grep -q 'UPSERT_NODE_SQL' "$GRAPH_RS" || fail "graph.rs must define UPSERT_NODE_SQL"
grep -q 'INSERT_EDGE_SQL' "$GRAPH_RS" || fail "graph.rs must define INSERT_EDGE_SQL"
grep -q 'EXPIRE_EDGE_SQL' "$GRAPH_RS" || fail "graph.rs must define EXPIRE_EDGE_SQL"
grep -q 'INSERT INTO memory_nodes' "$GRAPH_RS" || fail "must INSERT memory_nodes"
grep -q 'INSERT INTO memory_edges' "$GRAPH_RS" || fail "must INSERT memory_edges"
grep -q 'valid_until = now()' "$GRAPH_RS" || fail "expire must set valid_until"
grep -q 'write_graph' "$GRAPH_RS" || fail "graph.rs must expose write_graph"
grep -q 'extract_entities\|extract_from_payload\|apply_entity_extraction' "$GRAPH_RS" \
  || fail "graph.rs must expose entity extract path"
grep -q 'handle_graph_write_request' "$HANDLERS" || fail "handlers must expose graph write"
grep -q 'apply_entity_extraction' "$HANDLERS" || fail "handlers must call apply_entity_extraction"
grep -q 'GRAPH_WRITE_TASK' "$LIB" || fail "lib must define GRAPH_WRITE_TASK"
grep -Eq 'memory-graph-write\.md' "$ARCH" || fail "ARCHITECTURE must link memory-graph-write.md"
grep -Eqi 'graph.?write|그래프 구축|memory_nodes' "$DESIGN" || fail "DESIGN must cover graph write"
grep -Eq 'memory-graph-write\.md' "$ROADMAP" || fail "ROADMAP must link graph write doc"

# Walk caps must stay fixed (write must not collide with §6.2.4)
grep -q 'GRAPH_MAX_DEPTH: u32 = 2' "$LIB" || fail "GRAPH_MAX_DEPTH must remain 2"
grep -q 'walk_caps_unchanged_by_write_module\|GRAPH_MAX_DEPTH' "$GRAPH_RS" \
  || fail "graph tests must assert walk caps unchanged"

# SQL constants must not use WITH RECURSIVE (test assert! strings may mention it)
if grep -Eq 'WITH RECURSIVE' <<<"$(awk '/^pub const |^const /{p=1} p && /;/{print; p=0} p' "$GRAPH_RS")"; then
  fail "WITH RECURSIVE forbidden in graph write SQL"
fi
if grep -q 'accepted_stub' <<<"$(sed -n '/pub fn handle_graph_write_request/,/^}/p' "$HANDLERS")"; then
  fail "graph write handler must not return accepted_stub"
fi

(cd "$ROOT" && cargo test -p aura-memory --lib graph --offline -- --nocapture) \
  || fail "aura-memory graph tests failed"

# ROADMAP checkbox closed
if grep -qE '그래프 구축\(쓰기\).*미완' "$ROADMAP"; then
  fail "ROADMAP must mark 그래프 구축(쓰기) done"
fi

ok "graph write INSERT + valid_until + entity extract"
echo "check-memory-graph-write: PASS"
