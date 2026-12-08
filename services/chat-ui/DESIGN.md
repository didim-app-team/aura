# Chat UI (내부 설계)

계약·path: [`../../deploy/docs/chat-ui.md`](../../deploy/docs/chat-ui.md).  
Gateway: [`../../deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).

**참고 출처(문서만):** DidimAgentBuilder 소개서 · [`docs/asset/`](docs/asset/) · [`docs/screenshots/`](docs/screenshots/) — 코드/UI에 `Didim*` 금지. `docs/asset` 직접 import·빌드 연결 금지.

**이 문서 범위:** Vite SPA · Gallery · CreateAgentModal · AG-UI · A2UI · Settings · ephemeral publish client · Visual shell.  
**Non-goals:** Admin ops 셸 · secrets Key UI · OIDC · CopilotKit 패키지 · ACL/스케줄/History **persistence** · 첨부 업로드.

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

셸: LeftSidebar + Header + Content. 최근 채팅·paperclip·공개범위 칩·알림 벨은 **UI만**(빈 상태·disabled·장식).  
AG-UI / A2UI / HITL·툴 카드 **스키마·동작 변경 없음** — 표면 여백·보더만 토큰 정렬 가능.

---

## 스택 (admin-ui 정렬)

| 패키지 | 용도 |
|--------|------|
| Tailwind 4 + `@tailwindcss/vite` | 셸 · `--aura-chat-*` 토큰 |
| Pretendard (CDN) | 본문 글꼴 |
| `clsx` · `tailwind-merge` · `cva` | `cn()` · Button |
| `lucide-react` | 보조 아이콘 (커스텀 SVG 우선) |
| `zustand` · `zod` · RHF | settings · builder 폼 |
| `react-markdown` · `remark-gfm` | assistant 텍스트 |

---

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib/ag-ui-client.ts` | AG-UI SSE · uplink · `lastSeq` |
| `src/lib/a2ui-renderer.ts` | A2UI catalog(+`Citation`) |
| `src/lib/frontend-tools.ts` | 브라우저 allowlist → `tool_result` |
| `src/lib/sources.ts` | list/create/activate/publish |
| `src/lib/settings.ts` | zod · localStorage |
| `src/stores/settings.ts` | zustand |
| `src/components/shell/*` | ChatShell · AppSidebar · AppHeader |
| `src/components/Gallery.tsx` | 히어로·필터칩·에이전트 카드 |
| `src/components/CreateAgentModal.tsx` | 스플릿 빌더+테스트 채팅 |
| `src/components/MessageThread.tsx` | 버블 · HITL · 툴 카드 · A2UI |
| `src/components/Composer.tsx` | 입력 · paperclip(disabled) · 전송/Stop |
| `src/components/ErrorToast.tsx` | 우상단 오류 토스트 |
| `src/App.tsx` | Gallery \| Chat 셸 |
| `src/assets/icons/` | 스크린샷 패리티 SVG |

### ephemeral 테스트 경로

1. 폼 저장 전 테스트: `POST /v1/sources` (`entrypoint=aura:createAgent`, `ephemeral=true`) → `activate` → Gateway invoke.  
2. **Publish:** `POST /v1/sources/{id}/publish` → 갤러리 노출.  
3. cfg 내용 변경: 새 version + `ephemeral=true` (config 불변).

---

## Commands

```bash
cd services/chat-ui
npm ci
npm test
npm run build
```
