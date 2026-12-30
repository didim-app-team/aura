# agent_invoke (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #10 · #11 · #13 · §2 · §3.2 · §3.5 · §4.1 · §6.1.2 · §7 · §8.  
일정: [ROADMAP.md](../../ROADMAP.md) — createAgent · **런 제어 업링크**(cancel/HITL).  
와이어: [`deploy/docs/agent-invoke-mqt.md`](../../deploy/docs/agent-invoke-mqt.md) · [`deploy/docs/agent-invoke-create-agent.md`](../../deploy/docs/agent-invoke-create-agent.md) · [`deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md).  
패키징: [`deploy/docs/fission-node-archive.md`](../../deploy/docs/fission-node-archive.md) · [`deploy/docs/fission-python-archive.md`](../../deploy/docs/fission-python-archive.md).  
MCP: [`../mcp-invoke/DESIGN.md`](../mcp-invoke/DESIGN.md).

**이 문서 범위:** 핸들러 · `nodejs/`/`python/` · resolve · task-bridge · checkpoints · **`aura.control.<run_id>`**.  
**Non-goals:** custom-env · rust-env · Gateway edge 번역(B+에서는 agent emit) · live provider CI 필수.

---

## 경계

| 항목 | 값 |
|------|-----|
| 역할 | 턴 실행: resolve → recall → **`createAgent` turn** → mcp; 스트림; **control 구독**; done/error; checkpoints |
| topic | `aura.tasks.agent.invoke` → `aura.events.agent.invoke.done` / `aura.events.agent.invoke.error` (**task-bridge**) |
| 스트림 | `aura.stream.<run_id>` = **AG-UI + `seq`** (`ag-ui-emit` / `ag_ui_emit`; 레거시 `token`/`tool.*` 호출은 변환) |
| 제어 | 턴 중 exact `aura.control.<run_id>` 구독 — `cancel` / `hitl.resume` / `tool_result` / `a2ui.action` · 턴 종료 시 abort로 구독 해지 (메시지 없이도 pump 종료 — 없으면 응답 미반환) · `cancel`은 진행 중인 LLM 호출을 끊고, 그 뒤에는 도구를 실행하지 않으며, 런은 항상 `RUN_ERROR code=cancelled`로 끝난다. **이미 보낸 도구 호출은 되돌리지 못한다** — Node/Python 동일 |
| 실패 표시 | LLM 오류(비-2xx · 답이 없는 200 · 끊긴 스트림 · 연결 실패)는 빈 답이 아니라 `RUN_ERROR`다. 스트림에는 `message`=`code`(`llm_unavailable` · `llm_rate_limited` · `llm_budget_exceeded` · `llm_request_rejected` · `llm_stream_interrupted` · `llm_invalid_response` · `agent_step_limit` · `cancelled` · 모르는 오류=`agent_failed`)만 싣고 원문은 파드 로그에만 남긴다. 실패한 턴은 capture하지 않는다 — `run-errors.js` = `run_errors.py` |
| 메모리 | 턴 전 `aura.rpc.memory.recall`(`session_id` · `principal` · `query`=입력 텍스트) → 슬롯 패킹 주입 · 턴 끝 `aura.tasks.memory.capture` publish(`principal_id`·`agent_name`·`agent_version` 포함 — 채팅 기록 재개 대상 — recall이 사용자 단위로 세션을 넘어 회상) · capture 실패는 턴을 실패시키지 않음 — Node/Python 동일. resolve `source.ephemeral=true`이면 평가 턴과 같이 capture를 생략한다 |
| 답변 길이 | 한도는 LLM Gateway가 정한다([`llm-gateway/DESIGN.md`](../llm-gateway/DESIGN.md) «답변 길이»). `finish_reason=length`면 받은 글을 답으로 두고 `RUN_FINISHED`로 끝내며, `CUSTOM answer.truncated`(`tool_call`)로 알린다. 그 답의 도구 호출은 **하나도 실행하지 않는다** — 공급자가 잘린 인자의 JSON을 닫아 보낼 수 있다. 인자 JSON이 깨진 경우도 같다. 안내는 답변 글에 넣지 않는다 — Node/Python 동일 |
| 대화 이력 | task `messages`(또는 `input.messages`)의 user/assistant 텍스트 → **최근 12개 · 합계 6000자 · 메시지당 2000자** → LLM에 `이력 + 현재 입력`. 끝의 현재 입력과 같은 user 메시지는 제외. Node 스트림은 입력 메시지 수만큼 건너뛰고 새 AI 메시지만 토큰으로 낸다 — Node/Python 동일 |
| 도구 프레임 | MCP 호출마다 `tool.started`(`tool_call_id`·`args`)와 `tool.finished`(같은 `tool_call_id`·`result`=MCP 출력 JSON **최대 4000자**·실패 시 `error`) → AG-UI `TOOL_CALL_START`/`ARGS`/`END`/`RESULT`가 같은 `toolCallId`로 짝지어진다. id 없는 프레임은 열린 호출에 붙인다 — Node(`tool-frames.js`)/Python(`run_turn.tool_call_frames`) 동일 |
| 답변 출처 | 루트 createAgent 턴이 자르기 전 MCP 결과에서 출처를 모아 `CUSTOM answer.sources`로 낸다(`answer-sources.js` / `answer_sources.py`). 수집 실패는 턴을 실패시키지 않고, 번들이 보낸 같은 이벤트는 버린다 — 계약 [`chat-answer-sources.md`](../../deploy/docs/chat-answer-sources.md) |
| 토큰 스트리밍 | `stream`이면 LangGraph `streamMode: ['messages','values']` — 모델 토큰마다 `token` 프레임(AI 청크만 · 도구 출력·중첩 그래프 제외), 최종 답은 마지막 `values`. 채팅 모델(`GatewayChatModel`)은 `_streamResponseChunks`(js)/`_astream`(py)에서 LLM Gateway `stream: true` SSE 조각을 청크로 낸다. Gateway가 JSON으로 답하면 답 전체를 한 번 낸다 — Node/Python 동일 |
| MCP 호출 | 핸들러가 `principal` 주입 + `kind=mcp` resolve로 서버 `runtime`을 붙임 (rpc-bridge가 `runtime`으로 Function 선택 · 없으면 nodejs) · 대기 **27초**(rpc-bridge의 25초보다 길게 · 다른 RPC는 5초), 턴 시작 후 115초까지만 — 남은 시간이 1초 미만이면 보내지 않고 `run_time_exceeded` · 실패는 `{ok:false,error}`로 통일하고 모델에는 `TOOL CALL FAILED: …` 문장을 앞에 붙여 준다(번들 에이전트는 `{ok:false,error}`를 직접 받는다) — Node/Python 동일 |
| 실행 계급 | **async** · scale-to-zero via task-bridge/KEDA |
| runtime | `source_meta.runtime` 권위 · 메시지 스탬프 · Function 재검증 |
| Functions | `aura-agent-invoke` (nodejs) · `aura-agent-invoke-py` (python) |
| 패키징 | archive · `nodejs/` + `python/` |
| NATS deps | Node=`nats-deps.js` · Python=`nats_deps.py` — resolve/recall/mcp/`publish_stream` (Fission entry에서 connect) |
| Archive deps | Node/Python 기본 `BUILD_INSTALL_DEPS=full` · Node는 `npm` 없으면 **FAIL** · Python은 docker(musl) 없으면 **FAIL** · apply는 **storagesvc URL** (`apply-product.sh`) |
| Chat History 조각 | 핸들러가 자신이 발행하는 AG-UI 이벤트를 탭해 text·tool-call·a2ui 조각으로 축약(`transcript-parts.js` / `transcript_parts.py`) → capture `recent_turns[assistant].parts`. 번들은 관여 안 함 — 계약 [`chat-history-memory.md`](../../deploy/docs/chat-history-memory.md) |
| 스트림 dedupe | turn이 이미 `token`/`tool.started`를 내면 handler가 동일 프레임을 재발행하지 않음 (chat-ui concat 방지) |
| PG | `memory_*` **금지**. 예외=`agent_checkpoints`만 Pooler + `set_config(..., true)` · 계정 `aura_agent`([`agent-checkpoints.md`](../../deploy/docs/agent-checkpoints.md#db-계정)). A2A 연속성은 `created_at` 14일 안의 `kind=final`만. 원장 테이블은 읽지 않는다 |
| LLM | `assertFunctionLlmEgress` + LLM Gateway client only (§9.4) |

---

## 레이아웃

| 경로 | 역할 |
|------|------|
| `DESIGN.md` | 공통 계약 |
| `nodejs/` | LangChain.js `createAgent` · `run-control.js` · selftest |
| `python/` | 패리티 handler · `run_control.py` · `llm_gateway_model.py` · pytest |
| `testdata/` | 공유 JSON 픽스처 (`invoke_identifiers_only` · `agent_specs`) |

---

## 에이전트 스펙 (`cfg`)

resolve `cfg` 최상위. `runtime` 키는 금지. user overlay는 기존 1-depth merge(user wins)라 아래 키는 섹션 전체가 교체된다.

| 키 | 형태 | 규칙 |
|----|------|------|
| (`input.attachments`) | content_ref 메타 | 이번 턴 사용자 메시지에 본문·이미지로 붙인다([`chat-attachments.md`](../../deploy/docs/chat-attachments.md) "에이전트 읽기") |
| `system_prompt` | string | 없으면 `You are an Aura agent.` · 뒤에 `[Tools]`·`[Unavailable tools]`·`[Sources]`·`[Notes from other conversations]`·`[This conversation so far]`·`[Current time]` 블록이 붙는다([`agent-inject-contract.md`](../../deploy/docs/agent-inject-contract.md) "시스템 프롬프트 조립") |
| `model` | string | 없으면 `aura-default`. LLM은 Gateway client만. `aura-auto`면 Gateway 휴리스틱 라우팅 + 턴 간 `X-Aura-Route-Pin` 재전달(하향 금지) |
| `tools` | `{ server, version, name }[]` | 이 목록만 MCP 바인딩. 키 없음=레거시 범용 `mcp_tool`(input.tool). `[]`=툴 없음 |
| `tools[]` (서버 단위) | `{ server, version }` (`name` 없음) | 턴 시작에 `aura.rpc.mcp.tool` `action=list`로 그 서버의 툴 전부로 펼친다(Chat 빌더 형식). 목록은 서버별로 동시에 받는다. 실패한 서버는 툴 0개로 턴을 진행하되 **알린다** — 모델에는 `[Unavailable tools]` 블록, 사용자에게는 `CUSTOM tools.unavailable {servers}` |
| `temperature` | number `0..2` | 있으면 Gateway 요청 `temperature`로 전달. 범위 밖·비숫자는 무시(공급자 기본값) |
| `sub_agents` | `{ name, version, description }[]` | 같은 테넌트 `kind=agent` active 행 참조. 프롬프트·툴 인라인 금지 |

플랫폼 표식 entrypoint(`aura:createAgent`)는 이 cfg만 적용하고 GetObject를 호출하지 않는다. LLM은 `AURA_LLM_GATEWAY_URL`(기본 `http://aura-llm-gateway.aura.svc.cluster.local:8080`) → **`GatewayChatModel`(BaseChatModel)** → Gateway만. `cfg.tools` allowlist는 LangChain `tool`/`StructuredTool`로 바인딩해 `createAgent` 툴 루프(MCP 2+)를 탄다. `module.path:attr`이면서 `sig_uri`가 있으면 같은 object-store LRU로 읽고 `factory(cfg, secrets_ref)`가 `{ runTurn }`를 반환한다. 절차는 [`services/object-store/DESIGN.md`](../object-store/DESIGN.md). `runtime=custom` 이미지는 #11·격리 문서다.  
랩 `research-agent` 등록: [`register-scaffold-bundles.sh`](../../deploy/scripts/register-scaffold-bundles.sh) → entrypoint=`aura:createAgent`(scaffold zip은 admin 스키마용 · invoke 시 미사용).

서브에이전트는 부모 턴의 툴이다. 같은 `run_id`·admission·Function. 깊이 상한 2(루트 1 + 자식 1). 깊이 2에서는 자식 `sub_agents`를 붙이지 않고, 깊이 3 진입은 `agent_depth_exceeded`. 스택에 같은 `name@version`이 있으면 `agent_cycle`.

**A2A (`aura:a2a`)** — `source.entrypoint`가 `aura:a2a`면 createAgent·LLM Gateway 대신 `a2a-client`(`a2a_client`)가 `cfg.a2a_endpoint`로 A2A v1.0 JSON-RPC를 호출한다. 루트 턴과 서브에이전트 모두 같은 분기다(서브에이전트는 resolve 결과의 `source.entrypoint`로 판단). 전송은 `ctx.a2aFetch`(Node) / `a2a_transport`(Python) 주입 가능. Agent Card로 endpoint를 채우거나 검증하고, 같은 `session_id`+`principal_id`의 체크포인트에서만 서버 `contextId`를 이어 보내며 `INPUT_REQUIRED`는 `taskId`로 재개한다. Chat `input.a2a`는 무시한다. 인증 헤더는 `secrets_ref` 로더만. 와이어·매핑: [`deploy/docs/agent-a2a.md`](../../deploy/docs/agent-a2a.md).

스트림 `token` / `tool.started` / `tool.finished`에 `agent`(그 프레임을 낸 에이전트 이름)를 싣는다. 체크포인트 `state.agent`는 루트 태스크 이름이다.

payload의 `cfg` / `config` / `system_prompt` / `tools` / `sub_agents` / `bundle`은 `identifiers_only`로 거부한다.

---

## 도구 승인 게이트 (HITL 1단계 · `nodejs/tool-gate.js` · `python/tool_gate.py`)

설계 정본: [`deploy/docs/hitl-approval.md`](../../deploy/docs/hitl-approval.md) · 계약 §1 #22 · §9.8.

| 항목 | 설계 |
|------|------|
| 위치 | 핸들러 `bindMcp`(Node `handler.js` · Python 대칭) — 번들·서브에이전트가 받는 `mcpTool`은 모두 이 함수다. 번들은 게이트를 끄거나 우회 인자를 넣을 수 없다(`approval`은 게이트만 채운다 · 번들 값은 덮어씀) |
| 정책 입력 | 같은 경로의 `kind=mcp` resolve 응답 `tool_policies` + 에이전트 `cfg.tools[].approval_required`(조임만) → 유효 모드. resolve 실패 시 `AURA_HITL_ENFORCE=on`이면 `approval_policy_unavailable`(기존 "레거시 기본 runtime" 폴백은 정책에 적용하지 않음) |
| list | `deny` 도구는 LLM 도구 목록에서 제외 |
| call `required` | `hitl.request`(AG-UI `Interrupt` 필드) emit · `hitl.requested` 이벤트 · 체크포인트 `kind='interrupt'` → `runControl.waitHitl(id, 실효 timeout)` → 결정별 처리(승인=`approval` 첨부 호출 · 편집=스키마 검증 후 호출 · 거부/타임아웃=`TOOL_CALL_RESULT` 오류 + `hitl.expired`) |
| 실효 대기 | `min(timeout_s, 남은 functionTimeout − 15s)` · 기본 60s |
| 비대화형 | `stream=false`면 `approval_required_noninteractive` |
| 평가 | principal `aura-eval` · `stream=true` · `required`는 Gateway 자동 승인 · `deny` 유지 · 턴 끝 `memory.capture` 생략. 배포 전 ephemeral 빌더 테스트도 같다 |
| 인자 | JCS 해시 계산은 이벤트·체크포인트 기록용 — 결속 검증의 권위는 Gateway(서명)와 `mcp_invoke`(대조) |
| 번들 쪽 정보 | `run-turn`이 `_gate{tool_call_id, agent, approval_required, schema}`를 붙이고 게이트가 떼어 낸다 — 번들이 넣어도 승인을 **추가**할 수만 있다 |
| 결과 표시 | 결정 뒤 `CUSTOM hitl.resolved` → Chat 카드 접기 · History `hitl` 조각 |
| 키 | 서명·검증 키를 갖지 않는다 |
| 롤아웃 | `AURA_HITL_ENFORCE` `off`(기본) · `shadow`(판정·이벤트만 · `on`과 같은 판정) · `on` |

---

## Commands

```bash
bash deploy/scripts/check-agent-invoke.sh
bash deploy/scripts/check-python-env-parity.sh
bash deploy/scripts/build-agent-invoke-archive.sh
bash deploy/scripts/build-agent-invoke-python-archive.sh
node services/agent-invoke/nodejs/handler.selftest.js
node services/agent-invoke/nodejs/run-control.selftest.js
node services/agent-invoke/nodejs/run-errors.selftest.js   # LLM·도구 실패, 중단 (실제 createAgent + 로컬 HTTP)
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_run_errors.py -q)
node services/agent-invoke/nodejs/tool-gate.selftest.js   # 도구 승인 게이트
bash deploy/scripts/check-hitl-approval.sh
node services/agent-invoke/nodejs/run-turn-create-agent.selftest.js
node services/agent-invoke/nodejs/checkpoints.selftest.js
node services/agent-invoke/nodejs/a2a-client.selftest.js
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_a2a_client.py test_checkpoints.py -q)
bash deploy/scripts/smoke-a2a-live.sh
node services/agent-invoke/nodejs/transcript-parts.selftest.js
node services/agent-invoke/nodejs/answer-sources.selftest.js
(cd services/agent-invoke/python && ../../../.venv/bin/pytest test_answer_sources.py -q)
node services/agent-invoke/nodejs/attachments.selftest.js
(cd services/agent-invoke/python && ../../.venv/bin/pytest test_attachments.py test_run_control.py -q)
# aura-agent-invoke-orch (rs/) removed — SoR = Node/Python Function
```
