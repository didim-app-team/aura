# Chat UI (내부 설계)

계약·path: [`../../deploy/docs/chat-ui.md`](../../deploy/docs/chat-ui.md).  
AuthN: [`../../deploy/docs/chat-authn-edge.md`](../../deploy/docs/chat-authn-edge.md).  
ACL: [`../../deploy/docs/chat-identity-acl.md`](../../deploy/docs/chat-identity-acl.md).  
History: [`../../deploy/docs/chat-history-memory.md`](../../deploy/docs/chat-history-memory.md).  
Gateway: [`../../deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).

**참고 출처(문서만):** DidimAgentBuilder 소개서 · [`docs/asset/`](docs/asset/) · [`docs/screenshots/`](docs/screenshots/) — 코드/UI에 `Didim*` 금지. `docs/asset` 직접 import·빌드 연결 금지.

**이 문서 범위:** Vite SPA · Gallery · CreateAgentModal · AG-UI · A2UI · History 사이드바 · 첨부 · 피드백 · ephemeral publish · Visual shell.  
**Non-goals:** Admin ops 셸 · secrets Key UI · Gateway/control OIDC 내장 · CopilotKit · 스케줄 · verbatim transcript.

---

## Visual parity

룩·카피·아이콘·폰트는 스크린샷과 동일하게. 기능·프로토콜은 Aura 계약.

| 축 | 값 |
|----|-----|
| brand / accent | `#4F6FF6` (hover `#3A56D8`, press `#273EBB`) |
| ink / sidebar | `#292D30` |
| muted / tertiary | `#6A6F77` / `#A4A9AC` |
| content bg | `#F2F3F7` |
| border | `#C2C6C7` / `#E2E2E2` |
| radius | `0.5rem` |
| header | 65px |
| sidebar | `w-72` ↔ `w-20` |
| font | Pretendard |
| icons | `src/assets/icons/` (docs 복사 · 워드마크=Aura 텍스트) |

셸: LeftSidebar(검색+**History 실데이터**) + Header + Content. 알림 벨은 스텁 가능.  
AG-UI / A2UI / HITL·툴 카드 **스키마 변경 없음**.

---

## 스택 (admin-ui 정렬)

| 패키지 | 용도 |
|--------|------|
| Tailwind 4 + `@tailwindcss/vite` | 셸 · `--aura-chat-*` 토큰 |
| `pretendard` npm (dynamic subset) | 본문 글꼴 · CDN 금지 · Vite 번들 |
| `clsx` · `tailwind-merge` · `cva` | `cn()` · Button |
| `lucide-react` | 보조 아이콘 |
| `zustand` · `zod` · RHF | settings · builder 폼 |
| `react-markdown` · `remark-gfm` | assistant 텍스트 |

---

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib/ag-ui-client.ts` | AG-UI SSE · uplink · `lastSeq` |
| `src/lib/a2ui-renderer.ts` | A2UI catalog(+`Citation`) |
| `src/lib/frontend-tools.ts` | 브라우저 allowlist → `tool_result` |
| `src/lib/api-error.ts` | HTTP `ApiError` · `userMessageForApiError`(Login·토스트 공통 카피) |
| `src/components/FormErrorAlert.tsx` | 인라인 폼 오류(ErrorToast와 동일 보이스) |
| `src/lib/sources.ts` | list/create/activate/publish(+visibility) · list는 실패 시 throw |
| `src/lib/chat-history.ts` | memory sessions list/rename/hide/hydrate · list 실패 throw |
| `src/lib/favorites.ts` | `control_favorites` list/star/unstar/toggle |
| `src/lib/acl-filters.ts` | 갤러리 필터(visibility/owner/draft) · P1 RTL [`chat-rtl-p1.md`](../../deploy/docs/chat-rtl-p1.md) |
| `src/lib/attachments.ts` | MIME/한도 ·presign 업로드 · invoke metas |
| `src/lib/feedback.ts` | 👍👎 list/upsert/clear/toggle |
| `src/components/DragOverlay.tsx` | 드래그 앤 드롭 첨부 |
| `src/lib/settings.ts` | zod · localStorage · `isChatLabMode` (DEV/`VITE_AURA_CHAT_LAB`) |
| `src/lib/auth-session.ts` | `/auth/mode` · Login · JWT `aura.chat.session` · `POST /auth/password` |
| `src/lib/create-agent-form.ts` | dirty fingerprint → 새 ephemeral version |
| `src/stores/settings.ts` | zustand |
| `src/components/LoginForm.tsx` | local AuthN 로그인 (`mode=local`) |
| `src/components/ChangePasswordForm.tsx` | 본인 비밀번호 변경 |
| `src/components/shell/*` | ChatShell · AppSidebar · AppHeader |
| `src/components/Gallery.tsx` | 히어로·필터칩·카드·즐겨찾기 |
| `src/components/CreateAgentModal.tsx` | 스플릿 빌더+테스트 · MCP 선택 · 창의성 |
| `src/components/MessageThread.tsx` | `messageId` 버블 · HITL · 툴 · A2UI · 👍👎 |
| `src/components/StatePanel.tsx` | `STATE_SNAPSHOT` wholesale JSON 패널 |
| `src/components/Composer.tsx` | 입력 · 첨부 · 전송/Stop |
| `src/components/ErrorToast.tsx` | 우상단 오류(+복사) |
| `src/App.tsx` | Gallery \| Chat 셸 |

### ephemeral 테스트 경로

1. 폼 적용/테스트: `POST /v1/sources` (`aura:createAgent`, `ephemeral=true`) → activate → Gateway.  
2. **Publish:** visibility + `ephemeral=false`.  
3. cfg 변경(dirty fingerprint): **새 version** + ephemeral (캐시 hit 금지).  
4. 재연결: `subscribeRun(runId, afterSeq)` — GET `/events`만 (새 invoke 금지).  
5. Frontend tool: `status === 'complete'`만.  
6. Lab Settings: `isChatLabMode`일 때만 `LAB_DEFAULTS`/SettingsDrawer.

---

## Commands

```bash
cd services/chat-ui
npm ci
npm test
npm run build
```
