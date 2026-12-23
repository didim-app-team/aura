#!/usr/bin/env bash
# Chat UI P1 RTL: gallery filters · CreateAgent dirty · HITL/subscribeRun reconnect.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-rtl-p1.md"
UI="$ROOT/services/chat-ui"
[[ -f "$DOC" ]] || fail "missing $DOC"
grep -Eq '갤러리 필터|CreateAgent dirty|subscribeRun' "$DOC" || fail "doc must name RTL axes"
grep -Eq '새 .*(run|invoke)|invoke 금지' "$DOC" || fail "doc must forbid new invoke on reconnect"

FILTERS="$UI/src/lib/acl-filters.ts"
[[ -f "$FILTERS" ]] || fail "missing acl-filters"
grep -Eq "'all'|'tenant'|'group'|'mine'|'platform'|'draft'" "$FILTERS" \
  || fail "acl-filters must define all gallery filter ids"
grep -Eq 'filterAgents|matchesGalleryFilter' "$FILTERS" || fail "acl-filters helpers missing"

GALLERY="$UI/src/components/Gallery.tsx"
grep -Eq 'filterAgents' "$GALLERY" || fail "Gallery must call filterAgents"
grep -Eq "id: 'all'|id: 'tenant'|id: 'group'|id: 'mine'|id: 'platform'|id: 'draft'" "$GALLERY" \
  || fail "Gallery must expose five filter chips"

DIRTY="$UI/src/lib/create-agent-form.ts"
MODAL="$UI/src/components/CreateAgentModal.tsx"
grep -Eq 'createAgentFormFingerprint' "$DIRTY" || fail "missing fingerprint helper"
grep -Eq 'createAgentFormFingerprint' "$MODAL" || fail "CreateAgentModal must use fingerprint"
grep -Eq 'dirty' "$MODAL" || fail "CreateAgentModal must track dirty"
grep -Eq 'ensureEphemeralActive|createCreateAgentSource' "$MODAL" \
  || fail "CreateAgentModal must create ephemeral when dirty"
# dirty path must mint a fresh version (not reuse fixed 0.0.1 alone)
grep -Eq '0\.0\.1-\$\{|Date\.now|newId' "$MODAL" \
  || fail "dirty create must use unique version suffix"

APP="$UI/src/App.tsx"
CLIENT="$UI/src/lib/ag-ui-client.ts"
grep -Eq 'visibilitychange' "$APP" || fail "App must listen visibilitychange"
grep -Eq 'for await \(const y of client\.subscribeRun' "$APP" \
  || fail "App must await client.subscribeRun on reconnect"
# visibility reconnect path must not call client.run(
if grep -n 'visibilitychange\|subscribeRun\|client\.run' "$APP" \
  | grep -E 'client\.run\(' >/dev/null; then
  # allow client.run only outside reconnect — fail if run( appears in same file near onVis
  if grep -Eq 'client\.run\(|/v1/agent/invoke' <<<"$(grep -A40 'function onVis' "$APP")"; then
    fail "visibility reconnect must not invoke/run"
  fi
fi
grep -Eq 'hitlResume' "$CLIENT" || fail "ag-ui-client must expose hitlResume"
grep -Eq 'hitlResume' "$APP" || fail "App must wire HITL to hitlResume"
grep -Eq 'subscribeRun' "$CLIENT" || fail "ag-ui-client must expose subscribeRun"
grep -Eq 'after_seq' "$CLIENT" || fail "subscribeRun must pass after_seq"
(cd "$UI" && npx vitest run \
  src/lib/acl-filters.test.ts \
  src/lib/create-agent-form.test.ts \
  src/lib/ag-ui-client.test.ts \
  --reporter=dot) || fail "RTL vitest suite"

ok "chat-rtl-p1"
