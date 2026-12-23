# NATS task-bridge — agent/mcp async multi-runtime (M3.6)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #2 · §4.1.  
일정: [ROADMAP.md](../../ROADMAP.md) M3.6.  
multi-env: [`multi-env-followup.md`](multi-env-followup.md).  
코드: [`../../services/nats-task-bridge/`](../../services/nats-task-bridge/).  
매니페스트: [`../k8s/nats-task-bridge/`](../k8s/nats-task-bridge/).

**이 문서 범위:** JetStream pull → `runtime`→Function → Fission Router · resp/error publish · KEDA lag.  
**Non-goals:** 도메인 handler · memory tasks MQT 대체 · container 이미지 빌드.

---

## 왜 MQT가 아닌가

Fission MQT는 topic→Function **1:1**. 동일 `aura.tasks.agent.invoke`에 nodejs·python Function을 동시에 붙이면 경쟁 소비가 된다. sync RPC와 같이 **브리지가 Function만 고른다**.

## 계약

| 항목 | 값 |
|------|-----|
| Deployment | `aura-nats-task-bridge` · **ns `aura`** · **replicas≥2** · deps 포함 이미지 (initContainer `npm install` 금지) |
| Subjects | `aura.tasks.agent.invoke` · `aura.tasks.mcp.invoke` |
| Consumer | pull · stream `AURA_TASKS` · durable `aura_task_bridge_agent` / `aura_task_bridge_mcp` · **AckWait≥150s** · `MaxDeliver=5` · `bash deploy/scripts/ensure-task-bridge-consumers.sh` |
| 동시성 | Rust `tokio::spawn` dispatch + `Semaphore` · `TASK_MAX_INFLIGHT` 기본 **32**(권장 16–32) — consume 루프에서 await handle 금지(HOL). 빈 자리가 있을 때만 한 건씩 pull하므로 heartbeat 없이 기다리는 task가 없다(두 subject의 대기 pull이 자리를 하나씩 씀) |
| Lease | 장시간 Router invoke 중 `msg.working()` heartbeat(`TASK_WORKING_INTERVAL_MS` 기본 **10s**) — AckWait 만료 재전송(중복 실행) 방지 |
| 라우팅 | payload `runtime` (없으면 `nodejs`) → Function 표. `custom`은 payload `function` 접두사 allowlist ([`multi-env-followup.md`](multi-env-followup.md)) |
| 호출 | `POST {FISSION_ROUTER_URL}/fission-function/<name>` |
| 실행 횟수 | Function에 **최대 한 번** 전달. 시작되지 않은 것이 확실할 때만 다시 시도 — 아래 «실패 분류» |
| 응답 | Function 2xx body → `respTopic`; 비-2xx/예외 → `errorTopic`. 2xx라도 body `type`이 `*.error`이거나 JSON 객체가 아니면 `errorTopic`(Python Function은 실패도 200으로 답함) |
| 이벤트 소유자 | done·error 모두 `tenant_id` · `payload.{session_id,run_id}`, error는 `payload.principal_id`도 — **원본 task에서만** 복사(Function이 적은 값은 덮어씀 · task에 없으면 제거). erase 소유 판정([`compliance-erase.md`](compliance-erase.md))과 Gateway inflight 해제가 읽음 |
| `will_retry` | error 이벤트는 더 시도하지 않을 때 한 번만 발행하므로 항상 `false`(시도 중에는 발행하지 않음) |
| Chat | agent task가 실패하면 `aura.stream.<run_id>`에 `RUN_ERROR` → 화면에 실패 표시 + Gateway inflight 해제 |
| 종료 | SIGTERM이면 새 task를 받지 않고 시작한 task를 끝낸 뒤 종료 — `terminationGracePeriodSeconds: 220` |
| 스케일 | Bridge Deployment **replicas≥2** · Function 쪽 KEDA JetStream lag · **min=0 허용** |
| 금지 | 브리지 내 agent/mcp 도메인 로직 · PG · 언어별 이중 MQT |

| subject | respTopic | errorTopic |
|---------|-----------|------------|
| `aura.tasks.agent.invoke` | `aura.events.agent.invoke.done` | `aura.events.agent.invoke.error` |
| `aura.tasks.mcp.invoke` | `aura.events.mcp.invoke.done` | `aura.events.mcp.invoke.error` |

## 실패 분류

실행 중에 연락이 끊긴 task를 다시 실행하면 먼저 시작한 실행이 이미 부른 도구(메일 발송 등)가 또 실행될 수 있다. 그래서 **시작되지 않았다는 증거가 있을 때만** 다시 시도한다.

| 상황 | 판정 | 처리 |
|------|------|------|
| Function이 답함(실패·429·5xx 포함) | 끝남 | done 또는 error 이벤트 · Ack · DLQ 없음 |
| Router 연결 실패 · Router가 `executor/capacity_exceeded`(429) · `executor/specialization_failed` · `executor/executor_unavailable` · `function/connection_refused` · `function/dial_error`로 답함 | 시작 안 됨 | 1·2·4·8·8…초 간격으로 `TASK_START_WINDOW_MS`(기본 **60초**)까지 재시도 → 그래도 안 되면 `task_not_started` + DLQ(`may_have_run: false`) |
| 제한 시간 초과(110초) · 답이 도중에 끊김 · Router의 그 밖의 오류(`function/function_error` · `timeout/function_timeout` …) | **알 수 없음** | 다시 실행하지 않음 · `task_outcome_unknown` + DLQ(`may_have_run: true`) · 아직 도는 실행에 `aura.control.<run_id>` cancel |
| 같은 메시지가 다시 전달됨(`delivered > 1`) | **알 수 없음** | 위와 같음. 재시도는 브리지 안에서만 하므로, 재전달은 앞의 시도가 결과를 남기지 못했다는 뜻이다 |
| 허용되지 않은 `function` | 시작 안 됨 | `function_not_allowed` + DLQ(`may_have_run: false`) |

근거는 Fission **v1.27.0** 소스다. Router가 스스로 만든 오류에는 `X-Fission-Component` 헤더와 `{component, reason}` 본문이 있고(`pkg/router/functionHandler.go`), Function의 답에는 없다. `executor/*`는 파드를 배정받기 전, `connection_refused`·`dial_error`는 파드에 연결하기 전이다. Router도 연결 실패만 다시 시도하고 보낸 요청은 다시 보내지 않는다(`pkg/router/transport.go`). 5xx 상태 코드만으로는 구분되지 않는다. 목록에 없는 reason은 «알 수 없음»이다. `ROUTER_STRUCTURED_ERRORS=false`로 두면 헤더가 없어 Router 오류가 모두 «Function이 답함»이 된다(중복 실행은 없지만 재시도와 DLQ도 없음) — 켜 둔다(기본값).

**DLQ가 확인된 뒤에만 원본을 버린다.** DLQ 저장을 5번 실패하면 Nak(60초) — 다시 전달되면 실행하지 않고 저장만 다시 시도한다. `MaxDeliver=5`까지 실패하면 원본은 `AURA_TASKS`에 남는다(자동 처리 없음). 형식과 재처리: [`dlq-replay.md`](dlq-replay.md).

### 보장하지 않는 것

- **브리지가 강제 종료되면** 실행 중이던 task는 다시 실행하지 않고 실패로 알린다. 실제로는 성공했거나 아직 시작하지 않았을 수도 있다. 성공 뒤 ack가 유실돼도 같다: done 다음에 error가 한 번 더 나올 수 있다.
- **취소는 최선 노력이다.** 이미 시작한 도구 호출은 끝까지 가고, 외부 A2A 에이전트가 하던 일은 멈추지 못할 수 있다.
- **사용자가 같은 요청을 다시 보내거나** 운영자가 `--allow-rerun`으로 재처리하면 새 실행이다. 도구 자체의 멱등성은 이 브리지가 만들지 않는다.
- Function **안**의 재시도(LLM·MCP 호출)는 범위 밖이다.

## 게이트

```bash
bash deploy/scripts/check-nats-task-bridge.sh
cargo test -p aura-nats-task-bridge
NATS_SERVER_BIN=/path/to/nats-server cargo test -p aura-nats-task-bridge --test live_nats   # 로컬 nats-server · 없으면 건너뜀
bash deploy/scripts/ensure-task-bridge-consumers.sh   # live: AckWait=150s · MaxDeliver=5
```
