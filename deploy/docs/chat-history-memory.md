# Chat History (memory 카탈로그)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #5 · #9 · §5 · Chat: [`chat-ui.md`](chat-ui.md).  
DDL: [`../sql/memory_chat_sessions.sql`](../sql/memory_chat_sessions.sql) · [`../sql/memory_chat_messages.sql`](../sql/memory_chat_messages.sql).  
구현: [`../../services/memory/src/chat_history.rs`](../../services/memory/src/chat_history.rs) · HTTP [`chat_http.rs`](../../services/memory/src/chat_http.rs) · capture upsert in [`persist.rs`](../../services/memory/src/persist.rs).  
Topic LTM: [`memory-capture-topic-ltm.md`](memory-capture-topic-ltm.md).  
Checkpoints: [`agent-checkpoints.md`](agent-checkpoints.md).

**이 문서 범위:** 사이드바 **목록·이름·요약** SoR = memory `memory_chat_sessions`. **대화 원문** SoR = memory `memory_chat_messages` — 텍스트 + 턴 **조각(`parts`: text · tool-call · a2ui)**. UI 대화 복구 = hydrate `messages`를 라이브와 같은 렌더러로 그림(A2UI는 **보기 전용**) — 원문 없는 이전 세션만 요약+최근 턴 폴백. 세션 제목·요약 **재생성**(요청 시).  
**Non-goals:** AG-UI **이벤트** verbatim 로그(토큰 delta · `STATE_SNAPSHOT` · seq) · HITL 대기 카드 복원 · 다시 연 세션에서 A2UI action 재실행 · 첨부 원본 복제 · checkpoints를 History SoR로 사용 · 스케줄 · **평가(Evaluations) 턴**(capture 자체를 생략 · [`agent-observability-phoenix.md`](agent-observability-phoenix.md) §7) · **배포 전 ephemeral 빌더 테스트 턴**(capture 자체를 생략 · 테스트 창 안 이어가기는 invoke `messages`).

---

## 역할 분리

| 관심사 | SoR | 비고 |
|--------|-----|------|
| 목록 / rename / soft-delete / summary | `memory_chat_sessions` (`svc-memory` 쓰기) | Chat API list/rename/hide |
| 이어가기 컨텍스트 | 동일 `session_id` → recall inject | 요약 기반 |
| 대화 원문 | `memory_chat_messages` (`svc-memory` 쓰기 · capture TX) | `content`(텍스트) + `parts`(조각) · 턴당 `turn_id`+`idx` 멱등 |
| 조각 수집 | `agent_invoke` 핸들러(Node·Python) — 번들 **밖** AG-UI 발행 경로 | 하네스·커스텀 번들 무관 |
| UI hydrate | `messages`(원문+조각) · 폴백 summary + recent topic heads | 도구 카드·A2UI 복원 · A2UI 보기 전용 |
| HITL / 그래프 중단 재개 | `agent_checkpoints` (`agent_invoke`) | LangChain/`createAgent` 경로; 다른 runtime은 이후 각자 |

카피: 원문이 없어 요약으로 복구한 세션만 **“요약 기반 이어가기”** 명시.

---

## 스키마 (요약)

`memory_chat_sessions`: `tenant_id`, `session_id`, `principal_id`, `agent_name`, `agent_version`, `title`, `summary`, `updated_at`, `hidden_at` (soft-delete).  
FORCE RLS + `set_config('app.tenant_id', $1, true)`.

**capture/턴 종료:** topic LTM persist 직후 동일 TX에서 upsert — summary=`summary_text`(매 턴 갱신) · title=`topic_title`은 **세션 첫 행에서만** 쓰고 이후 턴은 기존 제목을 유지한다(rename·resummarize가 다음 턴에 덮이지 않게). `agent_*`는 capture payload. `principal_id`는 **첫 턴의 사용자로 정하고 바꾸지 않는다** — 다른 사용자의 턴은 저장하지 않는다(첫 턴에 사용자가 없었으면 다음에 온 사용자가 주인). resolve된 agent가 `ephemeral=true`이면 평가 턴과 같이 capture를 생략한다. 이미 남은 테스트 세션은 행을 지우지 않고 list/hydrate/recall에서 뺀다 — 해당 `(agent_name, agent_version)` source가 아직 ephemeral이거나, `source.publish` audit가 있고 세션 첫 메시지 시각(없으면 session `updated_at`)이 publish 시각보다 앞선 경우. publish audit가 없는 과거 published createAgent는 최초 메인 채팅과 구분하지 않는다.

**에이전트 재배포·복원:** 대체 버전은 `ephemeral=false`로 바로 등록돼 `source.publish` audit가 없다. 기존 세션을 새 버전으로 이어 쓰면 `agent_version`이 바뀌어도 History에 남는다([`chat-self-service.md`](chat-self-service.md) «게시 후 수정 · 이력 · 복원»).

`memory_chat_messages`: `tenant_id`, `session_id`, `principal_id`, `turn_id`, `idx`, `role`(`user|assistant`), `content`, `parts`(JSONB · 기본 `[]`), `created_at`. UNIQUE(`tenant_id`,`session_id`,`turn_id`,`idx`) · FORCE RLS. 같은 capture TX에서 payload `recent_turns`(agent-invoke Node/Python 공통: user 입력 + assistant 최종 텍스트)를 `ON CONFLICT DO NOTHING`으로 적재 — JetStream 재전달에도 중복 없음. `created_at`은 사용자가 요청한 시각(`turn_id`의 UUIDv7)이라, 재시도로 늦게 저장돼도 순서가 맞다. `content`는 64 KiB(문자)에서 자른다.  

**조각(`parts`) — assistant 메시지.** `agent_invoke`가 턴 동안 자신이 발행하는 AG-UI 이벤트를 축약해 `recent_turns[assistant].parts`로 보낸다(번들은 관여 안 함):

| 조각 | 형태 | 원천 이벤트 |
|------|------|-------------|
| text | `{type:"text", text}` | `TEXT_MESSAGE_*` (messageId별 연결) |
| tool-call | `{type:"tool-call", toolCallId, toolName, argsText, result, status:"complete"\|"error"}` | `TOOL_CALL_START/ARGS/END/RESULT` |
| a2ui | `{type:"a2ui", messages:[…]}` — **A2UI 메시지 원본 순서 그대로** | `CUSTOM name=a2ui` (`value`) |
| hitl | `{type:"hitl", interruptId, toolCallId, server, toolName, decision, argsHash}` — 결정만(대기 카드·인자 없음) | `CUSTOM name=hitl.resolved` |
| tools-unavailable | `{type:"tools-unavailable", servers:[…]}` | `CUSTOM name=tools.unavailable` |
| answer-truncated | `{type:"answer-truncated", toolCall}` | `CUSTOM name=answer.truncated` |
| answer-sources | `{type:"answer-sources", web, internal, sources:[…]}` — 필드·한도는 [`chat-answer-sources.md`](chat-answer-sources.md) | `CUSTOM name=answer.sources` |

A2UI는 렌더 결과가 아니라 원본 메시지를 저장하고 UI가 라이브와 같은 `applyA2uiMessages`(Chat 카탈로그)로 다시 그린다 → 같은 화면. 카탈로그에서 빠진 컴포넌트는 라이브와 같이 거부 표시. `hitl.request`·`STATE_SNAPSHOT`·`RAW`는 저장하지 않는다.  
**크기:** `argsText`·`result`는 각 8 KiB(문자)에서 자르고 `truncated:true`. 직렬화한 `parts`가 256 KiB를 넘으면 a2ui·tool 본문을 빼고 `{…, omitted:true}`만 남긴다(텍스트는 `content`에 유지 · 크기가 묶인 `answer-sources`는 그대로 보존). 큰 조각의 `content_ref`(Object Store) = 후속.  
**다시 연 세션의 A2UI:** 원 run이 끝나 action을 받을 곳이 없으므로 **보기 전용**(버튼 비활성).
**수명:** 세션 행과 같다 — hide=`hidden_at`이면 hydrate가 원문도 돌려주지 않는다(행은 보존). TTL·`compliance.erase` 대상은 세션·원문을 **함께** 다룬다(현재 둘 다 TTL 없음 · 파기된 대화에 승인 전 턴을 다시 쓰면 `session_erased`로 거부, 이후 턴은 저장 — [`compliance-erase.md`](compliance-erase.md)).

**UI 즉시 반영:** capture는 run 종료 몇 초 뒤 비동기로 끝난다. Chat UI는 전송 즉시 사이드바에 `pending` 행(제목=첫 메시지)을 넣고, run 종료 3s·10s 뒤 list를 다시 받아 서버 행으로 바꾼다. 서버에 끝내 없는 `pending` 행은 10분 뒤 버린다.

---

## Chat API (live)

| 동작 | Method · Path | 효과 |
|------|---------------|------|
| list | `GET /v1/chat/sessions` | principal 소유 · `hidden_at IS NULL` · leftover 빌더 테스트 세션 제외 · `updated_at` desc |
| rename | `PATCH /v1/chat/sessions/:id` | `{ title }` |
| hide | `DELETE /v1/chat/sessions/:id` | `hidden_at=now()` |
| hydrate | `GET /v1/chat/sessions/:id/hydrate` | `messages`[{`role`,`content`,`parts`,`turn_id`,`created_at`}] 시간순(최근 500) + summary + recent topic turns |
| resummarize | `POST /v1/chat/sessions/:id/resummarize` | 소유자만 · `memory_chat_messages` 원문 전체로 세션 **제목·요약**을 다시 만든다(LLM Gateway · 실패 시 503 `summarizer_unavailable` · 원문 없음 409 `no_transcript` · `updated_at` 유지). 요약은 다음 턴 capture가 topic 요약으로 다시 갱신한다. topic LTM(`memory_topic_summaries`·items·graph) 재구축 = 후속 |

헤더: `X-Aura-Tenant-Id` · `X-Aura-Principal-Id` · (프록시) Admin Bearer.

**배선:** `aura-memory-recall`가 SoR HTTP · admin-ui nginx `/v1/` → control-admin → `AURA_MEMORY_RECALL_URL` 프록시([`chat-history-proxy.js`](../../services/control/chat-history-proxy.js)).

---

## Commands

```bash
bash deploy/scripts/check-chat-history-memory.sh
cargo test -p aura-memory --lib chat_history
bash deploy/scripts/smoke-chat-history.sh
```
