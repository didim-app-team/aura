# Chat Feedback (👍👎 영속 · 감사)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #6 · §6.1 · Chat: [`chat-ui.md`](chat-ui.md).  
DDL: [`../sql/control_chat_feedback.sql`](../sql/control_chat_feedback.sql).  
구현: [`../../services/control/feedback.js`](../../services/control/feedback.js) · admin HTTP · UI [`../../services/chat-ui/src/lib/feedback.ts`](../../services/chat-ui/src/lib/feedback.ts).

**이 문서 범위:** assistant 메시지 **up/down** SoR = `control_chat_feedback` · `control_audit` 기록 · Chat 토글 HTTP.  
**Non-goals:** 자유문 코멘트 UI · MLflow 연동 · Phoenix 골든셋 연결(후속 · [`agent-observability-phoenix.md`](agent-observability-phoenix.md) §6) · Admin 피드백 대시보드 · 메시지 본문 저장.

---

## 역할

| 관심사 | SoR | 비고 |
|--------|-----|------|
| rating upsert/clear | `control_chat_feedback` | principal+message 유일 |
| 감사 | `control_audit` (`feedback.upsert` / `feedback.clear`) | actor=principal |
| UI | MessageThread FeedbackBar | 서버 왕복 + optimistic |

쓰기 소유: **`svc-control`만**.

---

## 스키마 (요약)

`control_chat_feedback`: `tenant_id`, `principal_id`, `session_id`, `message_id`, `run_id?`, `agent_name?`, `agent_version?`, `rating`∈{`up`,`down`}, FORCE RLS(`app.tenant_id`).  
`UNIQUE(tenant_id, principal_id, message_id)`.

---

## Chat API (live)

| 동작 | Method · Path | 효과 |
|------|---------------|------|
| list | `GET /v1/feedback?session_id=` | 해당 session · principal 소유 |
| upsert | `PUT /v1/feedback` | body `{ session_id, message_id, rating, run_id?, agent_name?, agent_version? }` + audit |
| clear | `DELETE /v1/feedback/:message_id` | 행 삭제 + audit |

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · Admin Bearer.

---

## Commands

```bash
bash deploy/scripts/check-chat-feedback.sh
node services/control/feedback.selftest.js
bash deploy/scripts/smoke-chat-feedback.sh
```
