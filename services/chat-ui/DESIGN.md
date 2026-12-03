# Chat UI (내부 설계)

계약·path: [`../../deploy/docs/chat-ui.md`](../../deploy/docs/chat-ui.md).  
Gateway: [`../../deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).

**이 문서 범위:** Vite SPA · Gateway adapter · agent picker · Settings(localStorage) · nginx bake 입력.  
**Non-goals:** Admin ops 화면 · OpenAI façade · OIDC · assistant-ui LocalRuntime(후속).

---

## 스택 (admin-ui 정렬)

| 패키지 | 용도 |
|--------|------|
| Tailwind 4 + `@tailwindcss/vite` | 셸 스타일 |
| `clsx` · `tailwind-merge` · `cva` | `cn()` · Button |
| `lucide-react` | 아이콘 |
| `zustand` · `zod` · RHF | settings persist · Settings 폼 |
| `react-markdown` · `remark-gfm` | assistant 렌더 (chat 전용) |

UI primitive는 admin-ui를 **복사·축소** (공유 패키지 없음).

---

## 모듈

| 경로 | 역할 |
|------|------|
| `src/lib/aura-gateway-adapter.ts` | invoke → SSE → content parts |
| `src/lib/sources.ts` | `GET /v1/sources` active agents |
| `src/lib/settings.ts` | zod 스키마 · localStorage · 에러 문구 |
| `src/stores/settings.ts` | zustand settings store |
| `src/components/SettingsDrawer.tsx` | tenant/principal/bearer (메인 숨김) |
| `src/components/MessageThread.tsx` | markdown · tools · auto-scroll |
| `src/components/Composer.tsx` | Enter send · Stop · IME(`isComposing`/`keyCode` 229) 가드 |
| `src/lib/composer-keys.ts` | Enter-to-send IME-safe 판정 |
| `src/App.tsx` | 셸 조립 |
| `vite.config.ts` | `base: '/chat/'` · Tailwind · `@` alias |

---

## Commands

```bash
cd services/chat-ui
npm ci
npm test
npm run build
```
