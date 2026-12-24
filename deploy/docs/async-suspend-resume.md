# 장기 비동기 작업 · 중단과 재개 (Suspend & Resume) (설계 초안 · 미구현)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #2 · #6 · #10 · #12 · #13 · #16 · #21 · #22 · §2.2 · §3.3 · §3.4 · §6.1.  
일정: [ROADMAP.md](../../ROADMAP.md) 「장기 비동기 응답 처리 (Suspend & Resume)」 · 「HITL 거버넌스 2단계」.  
관련 설계: [`agent-checkpoints.md`](agent-checkpoints.md) · [`hitl-approval.md`](hitl-approval.md) · [`agent-a2a.md`](agent-a2a.md) · [`mcp-invoke-dual.md`](mcp-invoke-dual.md) · [`gateway-fair-queue.md`](gateway-fair-queue.md) · [`chat-history-memory.md`](chat-history-memory.md).

**이 문서 범위:** 실행 시간이 `functionTimeout`(`agent_invoke` 120s · `mcp_invoke` 30~60s)을 넘어 수 분~수일 걸리는 작업을 **단일 중단·재개(Suspend & Resume) 메커니즘**으로 처리하는 설계 — ① 외부 비동기 API에 작업을 등록하고 **웹훅(Push)** 또는 **폴링(Pull · [MCP SEP-2663 Tasks](https://modelcontextprotocol.io/seps/2663-tasks-extension))** 으로 결과를 받는 MCP 호출, ② 장시간 걸리는 제3자 **A2A** 원격 작업([Push Notification](https://a2a-protocol.org/latest/topics/streaming-and-async/)·`GetTask`), ③ 결재·타인 승인을 기다리는 **HITL 2단계**([AG-UI 1.1 Interrupts](https://docs.ag-ui.com/concepts/interrupts)).

**Non-goals:**
- Temporal · Restate · Inngest 같은 별도 리플레이 워크플로 클러스터 도입 및 테넌트 번들 코드의 결정론(시간·난수 분리) 강제(§1 #1·#2 위반).
- 대기 중 Fission Function 파드·SSE 연결·Fair Queue inflight 슬롯 유지(대기 중 점유 자원 = 0).
- 폴링 도중 LLM·`agent_invoke` 반복 호출(완료 전까지 상태 확인만 수행해 토큰 비용 0).
- 무기한 대기(`expires_at` 없는 대기 행 금지).

---

## 1. 업계 대표 방식 비교와 채택 근거

| 구분 | A. 리플레이 워크플로 엔진 (Temporal · Restate · Inngest) | B. Checkpoint Suspend + Wait Ledger + Signal/Poll (채택) |
|------|----------------------------------------------------------|-----------------------------------------------------------|
| 원리 | 함수를 처음부터 재실행하되 완료된 Activity/Step은 저널 캐시 반환 · `wait_condition` / `Awakeable`로 대기 | 중단 지점의 그래프·메시지 상태를 체크포인트에 저장하고 런 종료 → 외부 웹훅·폴러·승인 신호 도착 시 체크포인트부터 새 런 재개 |
| 표준 정합 | 자체 SDK·런타임 종속 | [AG-UI 1.1 `Interrupt`](https://docs.ag-ui.com/concepts/interrupts) · [MCP SEP-2663 `Tasks`](https://modelcontextprotocol.io/seps/2663-tasks-extension) · [A2A Push Notification](https://a2a-protocol.org/latest/topics/streaming-and-async/) · LangGraph Checkpointer와 1:1 매핑 |
| Aura 적합성 | 별도 상태 클러스터 필요 · 기존 Node/Python 번들에 결정론 제약 강제 → **비채택** | 기존 PG(`agent_checkpoints` + `svc-control` 대기 원장) · NATS · Fair Queue 그대로 재사용 → **채택** |

---

## 2. 네 가지 시나리오의 단일 일반화 (`AsyncWait`)

근원이 달라도 런타임 관점에서는 모두 **「특정 `(run_id, interrupt_id, tool_call_id)`가 만료 시각(`expires_at`) 전까지 외부 결과 페이로드를 기다리며 멈춰 있는 상태」** 하나로 귀결된다.

| `kind` | 시작 조건 | 깨우기 경로 (Wake-up) | 재개 시 주입 값 |
|--------|-----------|----------------------|-----------------|
| `mcp_webhook` | MCP 도구가 외부 비동기 API에 `callback_url`로 작업을 걸고 `{ status: "accepted", mode: "webhook", external_job_id, expires_in_s }` 반환 | 외부 시스템 → `POST /hooks/v1/waits/:wait_id` (토큰 검증) | 웹훅 본문을 해당 `tool_call_id`의 도구 결과로 주입 |
| `mcp_poll` | 웹훅 미지원 API 또는 MCP SEP-2663 서버가 `{ status: "working", mode: "poll", task_id, poll_tool?, poll_interval_s, expires_in_s }` 반환 | 폴러가 `next_poll_at`마다 `aura.rpc.mcp.tool`(`tasks/get` 또는 `poll_tool`) 단발 호출 → 완료 시 깨움 | 최종 `result`(또는 실패)를 `tool_call_id` 결과로 주입 |
| `a2a_push` / `a2a_poll` | `aura:a2a` 호출이 즉시 끝나지 않고 `TASK_STATE_WORKING` / `INPUT_REQUIRED` 반환 | Agent Card `pushNotifications=true`면 같은 웹훅 수신 후 원격 `GetTask` 수거 · 아니면 `GetTask` 폴링 | 원격 최종 아티팩트/메시지를 턴·서브에이전트 결과로 주입 |
| `hitl` | `control_tool_policies` `mode=required` 중 장시간 승인(`approver=group\|tenant_admin` 등 HITL 2단계) | 승인자가 Chat 승인 대기함·API로 결정 제출 | 승인 시 Ed25519 `approval` 증명으로 원 MCP 도구 실행 후 계속 · 거부 시 거부 결과 주입 |

---

## 3. 컴포넌트 경계와 불변 규칙 정합

`ARCHITECTURE.md`의 쓰기 소유권과 네트워크 경계를 깨지 않도록 역할을 나눈다.

1. **`agent_invoke` (PG = `agent_checkpoints`만 · §1 #10):**
   - `control_*` 테이블에 직접 쓰지 않는다.
   - 중단 시점까지의 대화·완료된 도구 결과·대기 중인 `tool_call_id` 메타를 `agent_checkpoints` `kind='interrupt'`(이미 DDL에 존재 · 256 KiB 초과는 `content_ref`)로 저장한다.
2. **`svc-control` (`control_async_waits` 유일 쓰기 소유자 · §1 #6):**
   - 대기 원장 DDL(`FORCE RLS` + `set_config('app.tenant_id', $1, true)`), 웹훅 수신 검증, 폴링 스케줄링, 만료(`expired`) 처리를 전담한다.
3. **Gateway (PG 없음 유지 · Fair Queue 정본 · §1 #16 · §2):**
   - 중단과 동시에 기존 `run_id`의 Fair Queue `max_inflight` 슬롯을 해제한다.
   - 재개 신호는 `svc-control`이 직접 `AURA_TASKS`에 넣지 않고, 기존 `aura.rpc.gateway.quota`와 같은 패턴인 **`aura.rpc.gateway.resume`**(`aura-nats-rpc-bridge` → Gateway `POST /rpc`)으로 요청한다(§1 #1 서비스 간 직접 HTTP 금지 준수). Gateway는 테넌트 Fair Queue를 통과시켜 새 `run_id`를 발급하고 `aura.tasks.agent.invoke`를 발행한다(대량 웹훅 동시 도착 시 타 테넌트 기아 방지).

---

## 4. 생명주기와 경합 방지

```
[1. 예약(웹훅형)] agent_invoke ──aura.rpc.control.wait_prepare──► svc-control (status='preparing', callback_url+토큰 발급)
[2. 외부 등록]    agent_invoke ──aura.rpc.mcp.tool(_aura_callback)──► 외부 API 작업 등록 → {status:'accepted'|'working'}
[3. 중단·해제]    agent_invoke ──INSERT agent_checkpoints(kind='interrupt')
                              ──pub aura.events.agent.wait.requested──► svc-control (status='waiting')
                              ──pub RUN_FINISHED(outcome='interrupt')──► Gateway (inflight 슬롯 반환)
[4. 깨우기]       (a) POST /hooks/v1/waits/:wait_id  또는  (b) wait-poller → mcp.tool(poll)  또는  (c) HITL 결정
                 ──► svc-control: UPDATE ... SET status='resuming' WHERE status='waiting' (단 1회 원자 전이)
[5. 재개 실행]    svc-control ──aura.rpc.gateway.resume──► Gateway (Fair Queue 검사 · 새 run_id 발급)
                              ──pub aura.tasks.agent.invoke(parent_run_id, resume)──► agent_invoke
[6. 결과 반영]    agent_invoke: parent 체크포인트 복원 → tool_call_id 결과 주입 → LLM 후속 추론 → memory_capture 적재
```

### 핵심 보호 장치

1. **조기 웹훅 레이스(Early Callback) 방지:** 외부 API가 수십 ms 만에 웹훅을 호출해 `[3. 중단·해제]`보다 `[4. 깨우기]`가 먼저 도착할 수 있다. 웹훅형은 외부 API 호출 전에 `wait_prepare`로 행(`status='preparing'`)과 `callback_token`을 먼저 발급한다. `preparing` 상태에서 도착한 웹훅은 결과(`result_json` / `content_ref`)만 먼저 저장해 두었다가 `wait.requested`가 도착하는 즉시 `[5. 재개 실행]`으로 넘긴다.
2. **신호 멱등성(Idempotent Wake-up):** 외부 웹훅 재전송이나 폴러·취소 경합이 겹쳐도 `UPDATE control_async_waits SET status='resuming' WHERE id=$1 AND status='waiting' RETURNING *`에 성공한 단 한 번만 `gateway.resume`을 호출한다. 이미 처리된 웹훅 재전송에는 `200 OK`(멱등 수신 확인)만 돌려준다.
3. **부수효과 중복 실행 금지:** 재개된 `agent_invoke`는 처음부터 도구를 다시 부르지 않고 `parent_run_id`의 `interrupt` 체크포인트에 저장된 메시지·도구 결과를 그대로 복원한 뒤, 대기하던 `tool_call_id`의 결과만 채워 다음 모델 호출로 넘어간다.
4. **쿼터 백프레셔:** 재개 시 테넌트 Fair Queue가 가득 차 `429`가 나면 결과를 버리지 않고 `status='waiting_quota'`와 짧은 `next_retry_at`(지수 백오프)을 기록해 워커가 다시 `gateway.resume`을 시도한다.
5. **만료 상한(`expires_at` 필수):** 모든 대기는 테넌트/도구 상한(예: 기본 24h · 최대 7d) 이내의 `expires_at`을 가진다. 기한이 지나면 워커가 `status='expired'`로 바꾸고 타임아웃 오류 결과를 주입해 재개(또는 `aura.events.agent.wait.expired` 감사 기록 후 종료)한다.

---

## 5. 대기 원장 스키마 초안 (`control_async_waits` · FORCE RLS)

| 컬럼 | 타입 | 용도 |
|------|------|------|
| `id` (`wait_id`) | UUID PK | UUIDv7 · interrupt ID 겸 콜백 경로 키 |
| `tenant_id` | UUID NOT NULL | RLS 키 (`app.tenant_id` 트랜잭션 로컬 GUC) |
| `session_id` / `principal_id` | TEXT NOT NULL | 세션·요청 주체 결속 (`compliance.erase` 삭제 기준) |
| `parent_run_id` / `resumed_run_id` | TEXT | 중단한 런 ID / 재개로 발급된 새 런 ID |
| `agent_name` / `agent_version` | TEXT NOT NULL | 재개 대상 에이전트 고정 버전(§1 #19) |
| `tool_call_id` | TEXT | 결과를 주입할 도구 호출 ID |
| `kind` | TEXT NOT NULL | `'mcp_webhook'` \| `'mcp_poll'` \| `'a2a_push'` \| `'a2a_poll'` \| `'hitl'` |
| `status` | TEXT NOT NULL | `'preparing'` \| `'waiting'` \| `'waiting_quota'` \| `'resuming'` \| `'completed'` \| `'expired'` \| `'cancelled'` |
| `callback_token_hash` | TEXT | 웹훅 검증용 랜덤 토큰의 SHA-256 해시(원문 미저장 · 상수 시간 비교) |
| `poll_spec` | JSONB | 폴링 대상 `{ server, version, overlay_id?, tool, external_job_id, interval_s }` (시크릿 금지) |
| `next_poll_at` / `expires_at` | TIMESTAMPTZ | 다음 폴링/재시도 시각 · 필수 만료 시각 |
| `result_inline` / `result_ref` | JSONB / TEXT | `maskSecrets` 통과한 소형 결과(≤64 KiB) 또는 `refs/` `content_ref`(대형 결과) |

---

## 6. MCP 번들 작성 규약 (웹훅형 vs 폴링형)

MCP Function 자체는 기존대로 30~60초 안에 끝나는 무상태 호출을 유지한다.

- **웹훅형 번들:** 핸들러가 주입한 `context.callback_url`(예: `https://<public-host>/hooks/v1/waits/<wait_id>` + `Authorization: Bearer <callback_token>` 또는 쿼리/헤더 토큰)을 외부 비동기 API에 등록하고 `{ _aura_async: { mode: "webhook", external_job_id, expires_in_s } }`를 즉시 반환한다.
- **폴링형 번들 / MCP SEP-2663:** 외부 API가 웹훅을 지원하지 않으면 시작 도구가 `{ _aura_async: { mode: "poll", external_job_id, poll_tool: "check_job", poll_interval_s: 60, expires_in_s: 86400 } }`(또는 표준 SEP-2663 `CreateTaskResult` `{ resultType: "task", task: { taskId, status: "working", pollIntervalMs, ttlMs } }`)를 반환한다. 상태 조회 도구(`check_job` 또는 `tasks/get`)는 `{ status: "working" | "completed" | "failed", result?, error?, poll_interval_s? }`만 빠르게 반환한다.
- **개인 시크릿(`overlay_id`) 재사용:** 폴링 시 `svc-control`은 `poll_spec`의 `principal_id`와 `overlay_id`를 그대로 실어 `aura.rpc.mcp.tool`을 호출하므로 원래 사용자의 자격 증명으로 외부 작업 상태를 조회한다(평문 시크릿 보관 없음).

---

## 7. 사용자 경험(Chat UI) · 취소 · 개인정보 파기

1. **대기 표시와 오프라인 완료:** 런이 `RUN_FINISHED outcome=interrupt`로 끝나면 Chat 메시지에 「외부 작업 대기 중(예상 소요·만료 시각 · 취소 버튼)」 카드를 표시한다. 사용자가 창을 닫은 뒤 며칠 후 웹훅/폴링으로 재개 런이 돌더라도 `memory_capture`가 완료 답변을 `memory_chat_messages`·`memory_chat_sessions`에 저장하므로, 다시 Chat을 열면 이어진 답변이 그대로 복원된다.
2. **사용자 취소:** 대기 카드에서 취소를 누르면 `POST /v1/waits/:wait_id/cancel`(소유 `principal` 검증) → `status='cancelled'` 전이 후 최선을 다해 MCP 취소 도구(`tasks/cancel` / `cancel_tool`) 또는 A2A `CancelTask`를 호출한다.
3. **개인정보 파기(`compliance.erase`) · 체크포인트 보존:** 사용자·테넌트 파기 시 진행 중인 `control_async_waits` 행을 취소·삭제하고 `result_ref`(`refs/`) 객체와 `agent_checkpoints` 행을 함께 지운다. 또한 `agent_checkpoints`의 일반 만료 정리([ROADMAP 잔여 항목](../../ROADMAP.md#실구현배선-잔여-2026-12-22-코드-대조)) 도입 시 `status IN ('preparing','waiting','waiting_quota','resuming')`로 참조 중인 `parent_run_id` 체크포인트는 `expires_at` 전까지 보존한다.

---

## 8. 구현 전에 정할 것

1. **외부 웹훅 공개 경계** — nginx(`aura-admin-ui` / Ingress / Cloudflare Tunnel)에서 외부 콜백 전용 경로(`/hooks/v1/waits/:id`)만 인증 엣지 밖으로 열고 페이로드 크기·속도 제한(IP/테넌트 rate limit)을 어디서 자를지.
2. **폴러 실행 형태** — 1분 주기 K8s `CronJob`으로 둘지(유휴 파드 없음, 최소 폴링 간격 ≥60s), `aura-control-admin` 내부 경량 백그라운드 루프로 둘지(수 초 단위 폴링 가능, `SKIP LOCKED`로 멀티 레플리카 안전).
3. **여러 도구 동시 병렬 대기** — 한 턴에서 LLM이 장시간 도구 2개를 동시에 부를 때 모든 `wait_id`가 해결된 뒤 한 번만 재개(`barrier`)할지, 먼저 끝난 것부터 순차 대기할지([AG-UI Interrupts 규칙 #3](https://docs.ag-ui.com/concepts/interrupts)은 모든 열린 interrupt가 해결될 때 단일 `resume[]`로 재개).
4. **최대 대기 일수(TTL 상한)** — 테넌트/플랫폼 기본 상한(예: 기본 24시간, 최대 7일 vs 30일)과 만료 시 알림 채널.
