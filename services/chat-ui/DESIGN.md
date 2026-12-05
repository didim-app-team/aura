# Chat UI (내부 설계)

계약·path: [`../../deploy/docs/chat-ui.md`](../../deploy/docs/chat-ui.md).  
Gateway: [`../../deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).

**이 문서 범위:** Vite SPA · **AG-UI 클라이언트** · **A2UI catalog** · agent picker · Settings · nginx bake.  
**Non-goals:** Admin ops · OpenAI façade · OIDC · 풀스택 B.

---

## 스택 (admin-ui 정렬)

| 패키지 | 용도 |
|--------|------|
| Tailwind 4 + `@tailwindcss/vite` | 셸 |
| `clsx` · `tailwind-merge` · `cva` | `cn()` · Button |
| `lucide-react` | 아이콘 |
| `zustand` · `zod` · RHF | settings |
| `react-markdown` · `remark-gfm` | assistant 텍스트 |

---

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib/ag-ui-client.ts` | AG-UI SSE 파서 · uplink(cancel/HITL/tool/a2ui) |
| `src/lib/a2ui-renderer.ts` | A2UI catalog map · unknown 거부 |
| `src/lib/aura-gateway-adapter.ts` | App 경로 · AG-UI(+레거시) SSE · abort→cancel uplink |
| `src/lib/sources.ts` | active agents |
| `src/lib/settings.ts` | zod · localStorage |
| `src/stores/settings.ts` | zustand |
| `src/components/*` | Settings · MessageThread · Composer |
| `src/App.tsx` | 셸 |

---

## Commands

```bash
cd services/chat-ui
npm ci
npm test
npm run build
```
