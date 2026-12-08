#!/usr/bin/env bash
# control_favorites SoR contract + unit tests + Gallery client wiring.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

DOC="$ROOT/deploy/docs/chat-favorites.md"
SQL="$ROOT/deploy/sql/control_acl.sql"
[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$SQL" ]] || fail "missing $SQL"
grep -Eq 'control_favorites|/v1/favorites' "$DOC" || fail "doc must name table + HTTP"
grep -Eq 'CREATE TABLE IF NOT EXISTS control_favorites' "$SQL" || fail "sql table"
grep -Eq 'FORCE ROW LEVEL SECURITY' "$SQL" || fail "sql RLS"
[[ -f "$ROOT/services/control/favorites.js" ]] || fail "missing favorites.js"
[[ -f "$ROOT/services/chat-ui/src/lib/favorites.ts" ]] || fail "missing chat-ui favorites client"
grep -Eq 'listFavorites|putFavorite|deleteFavorite' "$ROOT/services/control/favorites.js" \
  || fail "favorites helpers"
grep -Eq '/v1/favorites|listFavorites|putFavorite' "$ROOT/services/control/admin-http.js" \
  || fail "admin-http must mount favorites routes"
grep -Eq 'favorites\.js' "$ROOT/services/control/Dockerfile" \
  || fail "Dockerfile must COPY favorites.js"
grep -Eq 'listFavorites|toggleFavorite' "$ROOT/services/chat-ui/src/App.tsx" \
  || fail "App must load/toggle favorites SoR"

(cd "$ROOT" && node services/control/favorites.selftest.js) || fail "favorites.selftest"
(cd "$ROOT/services/chat-ui" && npx vitest run src/lib/favorites.test.ts --reporter=dot) \
  || fail "chat-ui favorites vitest"
ok "chat-favorites"
