#!/usr/bin/env bash
# Chat UI gate: docs · adapter tests · build · nginx path contracts.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DOC="$ROOT/deploy/docs/chat-ui.md"
ADMIN_DOC="$ROOT/deploy/docs/admin-ui.md"
ARCH="$ROOT/ARCHITECTURE.md"
AGENTS="$ROOT/AGENTS.md"
ROADMAP="$ROOT/ROADMAP.md"
DESIGN="$ROOT/services/chat-ui/DESIGN.md"
UI="$ROOT/services/chat-ui"
NGINX="$ROOT/services/admin-ui/nginx.conf"
DOCKER="$ROOT/services/admin-ui/Dockerfile"
E2E="$ROOT/deploy/docs/gateway-agent-invoke-e2e.md"

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "OK: $*"; }

[[ -f "$DOC" ]] || fail "missing $DOC"
[[ -f "$DESIGN" ]] || fail "missing $DESIGN"
[[ -f "$UI/package.json" ]] || fail "missing chat-ui package.json"
[[ -f "$UI/src/lib/aura-gateway-adapter.ts" ]] || fail "missing adapter"
[[ -f "$UI/src/lib/settings.ts" ]] || fail "missing settings module"
[[ -f "$UI/src/lib/id.ts" ]] || fail "missing newId helper (insecure HTTP)"
grep -Eq 'newId' "$UI/src/App.tsx" || fail "App must use newId (not bare crypto.randomUUID)"
if grep -Eq 'crypto\.randomUUID' "$UI/src/App.tsx"; then
  fail "App.tsx must not call crypto.randomUUID directly"
fi

[[ -f "$UI/src/components/SettingsDrawer.tsx" ]] || fail "missing SettingsDrawer"
[[ -f "$UI/src/App.tsx" ]] || fail "missing App.tsx"
[[ -f "$UI/src/index.css" ]] || fail "missing index.css (Tailwind)"
[[ -f "$NGINX" ]] || fail "missing nginx.conf"
[[ -f "$DOCKER" ]] || fail "missing admin-ui Dockerfile"

grep -Eq '"zustand"' "$UI/package.json" || fail "chat-ui must depend on zustand (admin-ui stack)"
grep -Eq '"tailwindcss"' "$UI/package.json" || fail "chat-ui must depend on tailwindcss"
grep -Eq '"zod"' "$UI/package.json" || fail "chat-ui must depend on zod"
grep -Eq '"lucide-react"' "$UI/package.json" || fail "chat-ui must depend on lucide-react"
grep -Eq '"pretendard"' "$UI/package.json" || fail "chat-ui must depend on pretendard (local font bundle)"
grep -Eq "pretendard/dist/web/static/pretendard-dynamic-subset" "$UI/src/main.tsx" \
  || fail "main.tsx must import pretendard dynamic-subset CSS"
if grep -RInE 'cdn\.jsdelivr\.net|fonts\.googleapis|unpkg\.com/.+pretendard' "$UI/index.html" "$UI/src" 2>/dev/null | head -1 | grep -q .; then
  fail "chat-ui must not load fonts from CDN (use local pretendard package)"
fi
[[ -f "$UI/src/lib/api-error.ts" ]] || fail "missing api-error.ts"
grep -Eq 'toastMessageForApiError|ApiError' "$UI/src/lib/api-error.ts" \
  || fail "api-error must export ApiError / toastMessageForApiError"
grep -Eq 'userMessageForApiError' "$UI/src/lib/api-error.ts" \
  || fail "api-error must export userMessageForApiError"
grep -Eq 'userMessageForApiError|FormErrorAlert' \
  "$UI/src/components/LoginForm.tsx" "$UI/src/components/ChangePasswordForm.tsx" \
  || fail "Login/ChangePassword must use unified FormErrorAlert + userMessageForApiError"
[[ -f "$UI/src/components/FormErrorAlert.tsx" ]] || fail "missing FormErrorAlert"
grep -Eq 'toastMessageForApiError' "$UI/src/App.tsx" \
  || fail "App must surface list API errors via toastMessageForApiError"
if grep -nE 'if \(!res\.ok\) return (\[\]|new Set\(\))' \
  "$UI/src/lib/sources.ts" "$UI/src/lib/chat-history.ts" "$UI/src/lib/favorites.ts" \
  "$UI/src/lib/self-service.ts" 2>/dev/null | head -1 | grep -q .; then
  fail "list clients must not swallow HTTP errors as empty []/Set"
fi
grep -Eq 'ApiError|401|토스트|빈 목록' "$DOC" \
  || fail "chat-ui.md must document API error toast vs empty list"
grep -Eq 'aura\.chat\.settings|localStorage' "$DOC" || fail "chat-ui.md must document Settings localStorage"
grep -Eq 'aura\.chat\.session|/auth/mode|Login|비밀번호' "$DOC" \
  || fail "chat-ui.md must document local Login/session/password"
grep -Eq 'Tenant|display_name|테넌트 이름' \
  "$UI/src/components/LoginForm.tsx" \
  || fail "LoginForm must prompt tenant name (not UUID-only)"
[[ -f "$UI/src/lib/auth-session.ts" ]] || fail "missing auth-session.ts"
[[ -f "$UI/src/components/LoginForm.tsx" ]] || fail "missing LoginForm"
[[ -f "$UI/src/components/ChangePasswordForm.tsx" ]] || fail "missing ChangePasswordForm"
grep -Eq 'LoginForm|fetchAuthMode|aura\.chat\.session' "$UI/src/App.tsx" \
  || fail "App must gate local Login via auth mode/session"
if grep -Eq 'onChangePassword' "$UI/src/App.tsx"; then
  grep -Eq 'ChangePasswordForm|passwordOpen' "$UI/src/App.tsx" \
    || fail "App must wire ChangePasswordForm when onChangePassword set"
fi
grep -Eq 'subscribeRun' "$UI/src/lib/ag-ui-client.ts" || fail "ag-ui-client must expose subscribeRun"
grep -Eq 'subscribeRun' "$UI/src/App.tsx" || fail "App visibility reconnect must use subscribeRun"
grep -Eq 'isFrontendToolCallable|status === .complete' "$UI/src/App.tsx" || fail "App must gate frontend tools on complete"
grep -Eq 'isChatLabMode|VITE_AURA_CHAT_LAB' "$UI/src/lib/settings.ts" || fail "settings must gate lab mode"
grep -Eq 'includeEphemeral' "$UI/src/App.tsx" || fail "App must load agents with includeEphemeral for draft filter"
grep -Eq 'createAgentFormFingerprint|listActiveMcpSources' "$UI/src/components/CreateAgentModal.tsx" || fail "CreateAgent must dirty-fingerprint + MCP list"
grep -Eqi 'Non-goals' "$DOC" || fail "chat-ui.md must state Non-goals"
grep -Eq '/chat/' "$DOC" || fail "chat-ui.md must lock /chat/ path"
grep -Eq '/agent/' "$DOC" || fail "chat-ui.md must lock /agent/ path"
grep -Eqi 'Gallery|CreateAgent|ephemeral' "$DOC" || fail "chat-ui.md must document Gallery/CreateAgent/ephemeral"
grep -Eqi 'co-located|bake|Admin Chat' "$DOC" || fail "chat-ui.md must distinguish co-locate ≠ Admin Chat"
grep -Eq 'chat-authn-edge|AuthN' "$DOC" || fail "chat-ui.md must link AuthN edge"
grep -Eq 'chat-identity-acl|AuthZ|ACL' "$DOC" || fail "chat-ui.md must link ACL"
grep -Eq 'chat-history-memory|memory_chat_sessions|History' "$DOC" || fail "chat-ui.md must document History"
[[ -f "$ROOT/deploy/docs/chat-authn-edge.md" ]] || fail "missing chat-authn-edge.md"
[[ -f "$ROOT/deploy/docs/chat-identity-acl.md" ]] || fail "missing chat-identity-acl.md"
[[ -f "$ROOT/deploy/docs/chat-history-memory.md" ]] || fail "missing chat-history-memory.md"
[[ -f "$UI/src/lib/acl-filters.ts" ]] || fail "missing acl-filters"
[[ -f "$UI/src/lib/chat-history.ts" ]] || fail "missing chat-history client"
[[ -f "$UI/src/lib/attachments.ts" ]] || fail "missing attachments"
if grep -RInE 'Didim|didim|DidimAgentBuilder' "$UI/src" 2>/dev/null | head -1 | grep -q .; then
  fail "chat-ui src must not contain Didim*"
fi
[[ -f "$UI/src/components/Gallery.tsx" ]] || fail "missing Gallery"
[[ -f "$UI/src/components/CreateAgentModal.tsx" ]] || fail "missing CreateAgentModal"
grep -Eq 'Citation' "$UI/src/lib/a2ui-renderer.ts" || fail "A2UI catalog must include Citation"
grep -Eq 'smoke-gateway-agent-invoke|SSE' "$DOC" || fail "chat-ui.md must gate on live SSE"
# Main surface must not expose lab bearer field (Settings drawer only)
if grep -Eq 'Admin bearer \(catalog\)' "$UI/src/App.tsx"; then
  fail "App.tsx must not show Admin bearer on main surface"
fi
grep -Eqi 'Chat UI 기능|/chat/' "$ADMIN_DOC" || fail "admin-ui.md must mention /chat/ co-locate boundary"
grep -Eq 'chat-ui' "$ARCH" || fail "ARCHITECTURE must name Chat UI"
grep -Eq 'services/chat-ui' "$AGENTS" || fail "AGENTS must list services/chat-ui"
grep -Eq 'Chat UI' "$ROADMAP" || fail "ROADMAP must mention Chat UI"
grep -Eq 'chat-ui.md|Chat UI 선행' "$E2E" || fail "gateway E2E must reference Chat UI SSE gate"
grep -Eq 'location /chat/' "$NGINX" || fail "nginx must serve /chat/"
grep -Eq 'location /agent/' "$NGINX" || fail "nginx must proxy /agent/"
grep -Eq 'proxy_buffering off' "$NGINX" || fail "nginx /agent/ must disable buffering for SSE"
grep -Eq 'X-Aura-Tenant-Id|x-aura-tenant-id' "$NGINX" || fail "nginx /agent/ must forward X-Aura-* headers"
# Same-origin /agent/ → no browser CORS slice required (shared nginx)
if grep -Eqi 'Access-Control-Allow-Origin' "$NGINX"; then
  fail "nginx must not invent CORS for Chat (same-origin /agent/)"
fi
grep -Eq 'build-chat' "$DOCKER" || fail "Dockerfile must have build-chat stage"
grep -Eq '/usr/share/nginx/html/chat' "$DOCKER" || fail "Dockerfile must bake chat dist under /chat"
[[ ! -d "$ROOT/deploy/k8s/chat-ui" ]] || fail "must not add deploy/k8s/chat-ui Deployment"

ok "doc + nginx + dockerfile contracts"

(cd "$UI" && npm install --no-audit --no-fund >/dev/null && npm test && npm run build) \
  || fail "chat-ui test/build failed"
[[ -f "$UI/dist/index.html" ]] || fail "missing chat-ui dist/index.html"
ok "chat-ui test + build"

bash "$ROOT/deploy/scripts/check-chat-authn-edge.sh"
bash "$ROOT/deploy/scripts/check-chat-identity-acl.sh"
bash "$ROOT/deploy/scripts/check-chat-history-memory.sh"
bash "$ROOT/deploy/scripts/check-chat-favorites.sh"
bash "$ROOT/deploy/scripts/check-chat-attachments.sh"
bash "$ROOT/deploy/scripts/check-chat-feedback.sh"
bash "$ROOT/deploy/scripts/check-chat-rtl.sh"
ok "prod authn/acl/history gates"

echo "check-chat-ui: PASS"
