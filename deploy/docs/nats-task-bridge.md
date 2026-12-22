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
| 동시성 | Rust `tokio::spawn` dispatch + `InflightGate` · `TASK_MAX_INFLIGHT` 기본 **32**(권장 16–32) — consume 루프에서 await handle 금지(HOL) |
| Lease | 장시간 Router invoke 중 `msg.working()` heartbeat(`TASK_WORKING_INTERVAL_MS` 기본 **10s**) — AckWait 만료 재전송(중복 실행) 방지 |
| 라우팅 | payload `runtime` (없으면 `nodejs`) → Function 표. `custom`은 payload `function` 접두사 allowlist ([`multi-env-followup.md`](multi-env-followup.md)) |
| 호출 | `POST {FISSION_ROUTER_URL}/fission-function/<name>` |
| 응답 | Function 2xx body → `respTopic`; 비-2xx/예외 → `errorTopic`. 2xx라도 body `type`이 `*.error`이거나 JSON 객체가 아니면 `errorTopic`(Python Function은 실패도 200으로 답함) |
| 이벤트 소유자 | done·error 모두 `tenant_id` · `payload.{session_id,run_id}`, error는 `payload.principal_id`도 — **원본 task에서만** 복사(Function이 적은 값은 덮어씀 · task에 없으면 제거). erase 소유 판정([`compliance-erase.md`](compliance-erase.md))과 Gateway inflight 해제가 읽음 |
| `will_retry` | 호출 실패(Nak)는 시도마다 발행: 재전송이 남았으면 `true`, 마지막 시도와 재시도 없는 실패는 `false` |
| 스케일 | Bridge Deployment **replicas≥2** · Function 쪽 KEDA JetStream lag · **min=0 허용** |
| 금지 | 브리지 내 agent/mcp 도메인 로직 · PG · 언어별 이중 MQT |

| subject | respTopic | errorTopic |
|---------|-----------|------------|
| `aura.tasks.agent.invoke` | `aura.events.agent.invoke.done` | `aura.events.agent.invoke.error` |
| `aura.tasks.mcp.invoke` | `aura.events.mcp.invoke.done` | `aura.events.mcp.invoke.error` |

## 게이트

```bash
bash deploy/scripts/check-nats-task-bridge.sh
cargo test -p aura-nats-task-bridge
bash deploy/scripts/ensure-task-bridge-consumers.sh   # live: AckWait=150s · MaxDeliver=5
```
