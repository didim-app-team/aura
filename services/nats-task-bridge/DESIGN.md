# nats-task-bridge (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #2 · §4.1.  
런북: [`deploy/docs/nats-task-bridge.md`](../../deploy/docs/nats-task-bridge.md).  
매니페스트: [`deploy/k8s/nats-task-bridge/`](../../deploy/k8s/nats-task-bridge/).

**이 문서 범위:** JetStream pull → `runtime`→Function → Fission Router → done/error publish · 답을 못 받은 task의 DLQ 저장.  
**Non-goals:** 도메인 handler · memory batch/capture 대체 · PG · subject/durable 이름 변경.

## 경계

| 항목 | 값 |
|------|-----|
| Deployment | `aura-nats-task-bridge` · **ns `aura`** · **lab replicas=1**(목표≥2) · deps 포함 이미지 · `dev.orbstack.icon` |
| Subjects | `aura.tasks.agent.invoke` · `aura.tasks.mcp.invoke` |
| Durables | `aura_task_bridge_agent` · `aura_task_bridge_mcp` |
| 동시성 | 구독 루프에서 **await 금지** — 병렬 dispatch(HOL 금지) · `TASK_MAX_INFLIGHT`(기본 **32**) · `Semaphore` — 자리를 잡은 뒤 한 건씩 pull |
| 실행 횟수 | Function에 최대 한 번. `Attempt::NotStarted`만 `TASK_START_WINDOW_MS`(기본 **60s**)까지 브리지 안에서 재시도 · `delivered > 1`은 실행하지 않음 — 분류표와 근거는 런북 «실패 분류» |
| DLQ | 답을 못 받은 task → `aura.dlq.tasks.<agent\|mcp>.invoke` 저장 확인 → Term. `Nats-Msg-Id`로 중복 저장 방지 |
| 종료 | SIGTERM → 열린 pull(최대 5s)까지 받고, 시작한 task를 끝낸 뒤 종료 |
| Ack / lease | consumer **AckWait≥150s**(`TASK_ACK_WAIT_MS`) · `working()` Progress heartbeat(`TASK_WORKING_INTERVAL_MS` 기본 **10s**) · `MaxDeliver=5` · ensure=`ensure-task-bridge-consumers.sh` |
| 스케일 | Deployment lab=1(목표≥2) · Function 쪽 KEDA lag · min=0 허용 |
| 라우팅 | `runtime`→Function. `custom`은 payload `function` 접두사 allowlist |
| 트레이스 | NATS 헤더 `traceparent`(W3C 형식이 맞을 때만)를 Router 요청 HTTP 헤더로 옮긴다 — 같은 값을 `x-aura-traceparent`에도 싣는다(Fission Router가 `traceparent`를 바꿔 넣음) · 스팬은 만들지 않음 — [`agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §2 |
| 금지 | handler 로직 · 언어별 MQT 이중 구독 |

## 구현

| 경로 | 상태 |
|------|------|
| `src/` (Rust · `aura-nats-task-bridge`) | **제품 이미지** · distroless · 동일 env/durable |
| Node | **제거됨** |

## Commands

```bash
cargo test -p aura-nats-task-bridge
NATS_SERVER_BIN=/path/to/nats-server cargo test -p aura-nats-task-bridge --test live_nats
docker build -f services/nats-task-bridge/Dockerfile -t aura/nats-task-bridge:local .
bash deploy/scripts/check-nats-task-bridge.sh
bash deploy/scripts/ensure-task-bridge-consumers.sh
```
