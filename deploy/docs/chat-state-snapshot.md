# Chat STATE_SNAPSHOT · messageId 버블

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #13 · Wire: [`gateway-sse-ws.md`](gateway-sse-ws.md) · Chat: [`chat-ui.md`](chat-ui.md).  
구현: [`../../services/chat-ui/src/lib/ag-ui-client.ts`](../../services/chat-ui/src/lib/ag-ui-client.ts) · [`MessageThread.tsx`](../../services/chat-ui/src/components/MessageThread.tsx) · [`StatePanel.tsx`](../../services/chat-ui/src/components/StatePanel.tsx).

**이 문서 범위:** AG-UI **`messageId`별 assistant 버블**(단일 text concat 금지) · **`STATE_SNAPSHOT` 패널**(wholesale replace).  
**Non-goals:** `STATE_DELTA` 패치 적용 · `MESSAGES_SNAPSHOT` · oidc · verbatim transcript SoR.

---

## 경계

| 규칙 | 값 |
|------|-----|
| TEXT_MESSAGE_START | `messageId`로 새 text part 예약(없으면 CONTENT에서 생성) |
| TEXT_MESSAGE_CONTENT | **같은 `messageId`에만** delta append · 다른 id = 별 버블 |
| TEXT_MESSAGE_END | UI no-op(스트리밍 종료 마커) |
| STATE_SNAPSHOT | `snapshot`으로 패널 state **전체 교체**(merge 금지) |
| Feedback | thumbs = AG-UI `messageId`(없으면 ChatMessage.id) |

재연결(`after_seq`): 버퍼 밖이면 snapshot 힌트만 — 완벽 재현 비보장(ARCHITECTURE §1 #13).

---

## Commands

```bash
bash deploy/scripts/check-chat-state-snapshot.sh
(cd services/chat-ui && npx vitest run src/lib/ag-ui-client.test.ts)
```
