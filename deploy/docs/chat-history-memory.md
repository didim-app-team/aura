# Chat History (memory 카탈로그)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #5 · #9 · §5 · Chat: [`chat-ui.md`](chat-ui.md).  
DDL: [`../sql/memory_chat_sessions.sql`](../sql/memory_chat_sessions.sql) · [`../sql/memory_chat_messages.sql`](../sql/memory_chat_messages.sql).  
구현: [`../../services/memory/src/chat_history.rs`](../../services/memory/src/chat_history.rs) · HTTP [`chat_http.rs`](../../services/memory/src/chat_http.rs) · capture upsert in [`persist.rs`](../../services/memory/src/persist.rs).  
Topic LTM: [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md).  
Checkpoints: [`agent-checkpoints.md`](agent-checkpoints.md).

**이 문서 범위:** 사이드바 **목록·이름·요약** SoR = memory `memory_chat_sessions`. **대화 원문(user/assistant 텍스트)** SoR = memory `memory_chat_messages`. UI 대화 복구 = hydrate `messages`(원문) — 원문 없는 이전 세션만 요약+최근 턴 폴백.  
**Non-goals:** AG-UI **이벤트** verbatim 로그(도구 호출·STATE·A2UI 프레임) · 첨부 원본 복제 · checkpoints를 History SoR로 사용 · 스케줄.

---

## 역할 분리

| 관심사 | SoR | 비고 |
|--------|-----|------|
| 목록 / rename / soft-delete / summary | `memory_chat_sessions` (`svc-memory` 쓰기) | Chat API list/rename/hide |
| 이어가기 컨텍스트 | 동일 `session_id` → recall inject | 요약 기반 |
| 대화 원문 | `memory_chat_messages` (`svc-memory` 쓰기 · capture TX) | user/assistant **텍스트만** · 턴당 `turn_id`+`idx` 멱등 |
| UI hydrate | `messages`(원문) · 폴백 summary + recent topic heads | 도구 카드·A2UI는 복원 안 함 |
| HITL / 그래프 중단 재개 | `agent_checkpoints` (`agent_invoke`) | LangChain/`createAgent` 경로; 다른 runtime은 이후 각자 |

카피: 원문이 없어 요약으로 복구한 세션만 **“요약 기반 이어가기”** 명시.

---

## 스키마 (요약)

`memory_chat_sessions`: `tenant_id`, `session_id`, `principal_id`, `agent_name`, `agent_version`, `title`, `summary`, `updated_at`, `hidden_at` (soft-delete).  
FORCE RLS + `set_config('app.tenant_id', $1, true)`.

**capture/턴 종료:** topic LTM persist 직후 동일 TX에서 title=`topic_title` · summary=`summary_text` upsert (`principal_id`/`agent_*`는 capture payload).

`memory_chat_messages`: `tenant_id`, `session_id`, `principal_id`, `turn_id`, `idx`, `role`(`user|assistant`), `content`, `created_at`. UNIQUE(`tenant_id`,`session_id`,`turn_id`,`idx`) · FORCE RLS. 같은 capture TX에서 payload `recent_turns`(agent-invoke Node/Python 공통: user 입력 + assistant 최종 텍스트)를 `ON CONFLICT DO NOTHING`으로 적재 — JetStream 재전달에도 중복 없음. `content`는 64 KiB(문자)에서 자른다.  
**수명:** 세션 행과 같다 — hide=`hidden_at`이면 hydrate가 원문도 돌려주지 않는다(행은 보존). TTL·`compliance.erase` 대상은 세션·원문을 **함께** 다룬다(현재 둘 다 TTL 없음 · erase는 crypto-shred 계획 단계 = M5 잔여).

**UI 즉시 반영:** capture는 run 종료 몇 초 뒤 비동기로 끝난다. Chat UI는 전송 즉시 사이드바에 `pending` 행(제목=첫 메시지)을 넣고, run 종료 3s·10s 뒤 list를 다시 받아 서버 행으로 바꾼다. 서버에 끝내 없는 `pending` 행은 10분 뒤 버린다.

---

## Chat API (live)

| 동작 | Method · Path | 효과 |
|------|---------------|------|
| list | `GET /v1/chat/sessions` | principal 소유 · `hidden_at IS NULL` · `updated_at` desc |
| rename | `PATCH /v1/chat/sessions/:id` | `{ title }` |
| hide | `DELETE /v1/chat/sessions/:id` | `hidden_at=now()` |
| hydrate | `GET /v1/chat/sessions/:id/hydrate` | `messages`[{`role`,`content`,`turn_id`,`created_at`}] 시간순(최근 500) + summary + recent topic turns |

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · (프록시) Admin Bearer.

**배선:** `aura-memory-recall`가 SoR HTTP · admin-ui nginx `/v1/` → control-admin → `AURA_MEMORY_RECALL_URL` 프록시([`chat-history-proxy.js`](../../services/control/chat-history-proxy.js)).

---

## Commands

```bash
bash deploy/scripts/check-chat-history-memory.sh
cargo test -p aura-memory --lib chat_history
bash deploy/scripts/smoke-chat-history.sh
```
