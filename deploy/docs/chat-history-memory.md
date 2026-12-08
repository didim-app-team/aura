# Chat History (memory 카탈로그)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #5 · #9 · §5 · Chat: [`chat-ui.md`](chat-ui.md).  
DDL: [`../sql/memory_chat_sessions.sql`](../sql/memory_chat_sessions.sql).  
구현: [`../../services/memory/src/chat_history.rs`](../../services/memory/src/chat_history.rs) · HTTP [`chat_http.rs`](../../services/memory/src/chat_http.rs) · capture upsert in [`persist.rs`](../../services/memory/src/persist.rs).  
Topic LTM: [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md).  
Checkpoints: [`agent-checkpoints.md`](agent-checkpoints.md).

**이 문서 범위:** 사이드바 **목록·이름·요약** SoR = memory `memory_chat_sessions`. UI 대화 복구 = memory hydrate(요약+최근 턴).  
**Non-goals:** AG-UI 이벤트 verbatim transcript 테이블 · checkpoints를 History 목록 SoR로 사용 · 스케줄.

---

## 역할 분리

| 관심사 | SoR | 비고 |
|--------|-----|------|
| 목록 / rename / soft-delete / summary | `memory_chat_sessions` (`svc-memory` 쓰기) | Chat API list/rename/hide |
| 이어가기 컨텍스트 | 동일 `session_id` → recall inject | 요약 기반 |
| UI hydrate | summary + recent topic heads | 완전 로그 복제 아님 |
| HITL / 그래프 중단 재개 | `agent_checkpoints` (`agent_invoke`) | LangChain/`createAgent` 경로; 다른 runtime은 이후 각자 |

카피: 사용자에게 **“요약 기반 이어가기”** 명시.

---

## 스키마 (요약)

`memory_chat_sessions`: `tenant_id`, `session_id`, `principal_id`, `agent_name`, `agent_version`, `title`, `summary`, `updated_at`, `hidden_at` (soft-delete).  
FORCE RLS + `set_config('app.tenant_id', $1, true)`.

**capture/턴 종료:** topic LTM persist 직후 동일 TX에서 title=`topic_title` · summary=`summary_text` upsert (`principal_id`/`agent_*`는 capture payload).

---

## Chat API (live)

| 동작 | Method · Path | 효과 |
|------|---------------|------|
| list | `GET /v1/chat/sessions` | principal 소유 · `hidden_at IS NULL` · `updated_at` desc |
| rename | `PATCH /v1/chat/sessions/:id` | `{ title }` |
| hide | `DELETE /v1/chat/sessions/:id` | `hidden_at=now()` |
| hydrate | `GET /v1/chat/sessions/:id/hydrate` | summary + recent topic turns |

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · (프록시) Admin Bearer.

**배선:** `aura-memory-recall`가 SoR HTTP · admin-ui nginx `/v1/` → control-admin → `AURA_MEMORY_RECALL_URL` 프록시([`chat-history-proxy.js`](../../services/control/chat-history-proxy.js)).

---

## Commands

```bash
bash deploy/scripts/check-chat-history-memory.sh
cargo test -p aura-memory --lib chat_history
bash deploy/scripts/smoke-chat-history.sh
```
