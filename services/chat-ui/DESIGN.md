# Chat UI (내부 설계)

계약·path: [`../../deploy/docs/chat-ui.md`](../../deploy/docs/chat-ui.md).  
Gateway: [`../../deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).

**참고 출처(문서만):** DidimAgentBuilder 소개서 — 코드/UI에 `Didim*` 금지.

**이 문서 범위:** Vite SPA · Gallery · CreateAgentModal · AG-UI · A2UI · Settings · ephemeral publish client.  
**Non-goals:** Admin ops 셸 · secrets Key UI · OIDC · CopilotKit 패키지 · ACL/스케줄/History UI.

---

## 스택 (admin-ui 정렬)

| 패키지 | 용도 |
|--------|------|
| Tailwind 4 + `@tailwindcss/vite` | 셸 · `--aura-chat-*` 토큰 |
| `clsx` · `tailwind-merge` · `cva` | `cn()` · Button |
| `lucide-react` | 아이콘 |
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
| `src/components/Gallery.tsx` | 검색+에이전트 카드 |
| `src/components/CreateAgentModal.tsx` | 스플릿 빌더+테스트 채팅 |
| `src/components/MessageThread.tsx` | HITL 폼 · 툴 카드 · A2UI |
| `src/components/Composer.tsx` | 입력 · Send/Stop · reasoning(cfg) |
| `src/App.tsx` | Gallery \| Chat 셸 |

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
