# Gateway · `run_id` · AG-UI 풀스택(B+) · principal 인가

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #13 · §3.5 · §7.  
일정: [ROADMAP.md](../../ROADMAP.md) — AG-UI B+.

## 범위

**이 문서 범위:** 제출 wire · `run_id`(UUIDv7 Gateway 발급) · `aura.stream` 구독 · **AG-UI pass-through + `seq`/`after_seq`** · **`aura.control` 업링크** · 인가.  
**Non-goals:** Fair Queue 수치 · NATS KV · live LLM · `mcp_invoke` · 단일 POST 즉시 SSE façade(non-SoR).

## 제출

`POST /v1/agent/invoke` → **202** + `{ run_id, stream, protocol: "ag-ui", … }`.

- SoR = **202 + SSE/WS** (Fair Queue · task-bridge 콜드스타트).
- Body는 Aura 식별자 + AG-UI `RunAgentInput` 호환 필드 normalize (`threadId`→`session_id`, `messages`/`tools`/`context`/`state`/`forwardedProps`, 클라이언트 `runId` 무시).

## 클라이언트 채널 (AG-UI)

| 채널 | 경로 | 방향 | 비고 |
|------|------|------|------|
| SSE | `GET /v1/runs/:run_id/events?after_seq=` | 하향 | `after_seq`로 hub buffer replay · 끝난 뒤 300초까지, 그 뒤는 404 `run_not_found` |
| WebSocket | `GET /v1/runs/:run_id/ws` | **양방향** (권장) | 하향=AG-UI JSON · 상향=control |
| Control POST | `POST /v1/runs/:run_id/control` | 상향 | cancel / HITL / tool_result / a2ui.action |

NATS: Gateway는 **exact** `aura.stream.<run_id>` 구독. 페이로드 SoR = **AG-UI + 단조 `seq`**. 레거시 Aura 프레임은 이행기만 번역. 업링크는 **exact** `aura.control.<run_id>`. 와일드카드 **금지**.  
다른 principal의 `run_id` 구독·업링크는 **403** (`principal_forbidden`).

### 하향 이벤트 (대표)

| `type` | 의미 |
|--------|------|
| `RUN_STARTED` / `RUN_FINISHED` / `RUN_ERROR` | 런 경계 |
| `TEXT_MESSAGE_{START,CONTENT,END}` | 안정 `messageId` |
| `TOOL_CALL_{START,ARGS,END,RESULT}` | 안정 `toolCallId` |
| `CUSTOM` (`hitl.request` / `hitl.resolved` / `a2ui`) | HITL 요청 · 결정 · A2UI |
| `STATE_SNAPSHOT` | 재동기화 힌트 |

### 업링크

| AG-UI / POST body `type` | control `type` |
|--------------------------|----------------|
| `cancel` | `cancel` (+ inflight `release`) |
| `hitl.resume` | `hitl.resume` (+ Gateway 발급 `approval`) |
| `tool_result` | `tool_result` |
| `a2ui.action` | `a2ui.action` |

**도구 승인:** `hitl.resume` body `{interrupt_id, payload:{decision: approve|edit|reject, args?, comment?}}`. Gateway는 pass-through한 `hitl.request`로 대기 interrupt를 기록하고, 없거나 만료면 **409** `interrupt_not_pending`. `approve`/`edit`이면 인자 JCS 해시에 결속된 Ed25519 증명을 붙여 publish하고 `aura.events.agent.hitl.decided`를 남긴다 — [`hitl-approval.md`](hitl-approval.md) §4.3 · §5.

## 검증

- `cargo test -p aura-gateway`
- `deploy/scripts/check-gateway-sse-ws.sh`
- Live E2E: [`gateway-agent-invoke-e2e.md`](gateway-agent-invoke-e2e.md)
- `after_seq` live: `smoke-gateway-after-seq.sh` · 스위트 [`lab-e2e-suite.md`](lab-e2e-suite.md)
