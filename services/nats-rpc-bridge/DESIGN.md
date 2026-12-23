# nats-rpc-bridge (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #2 · §3.3 · §4.2.  
매니페스트: [`deploy/k8s/nats-rpc-bridge/`](../../deploy/k8s/nats-rpc-bridge/).  
하드코드: [`deploy/docs/memory-control-hardcode.md`](../../deploy/docs/memory-control-hardcode.md).

**이 문서 범위:** NATS Core Request-Reply 구독 → HTTP 중계 → `msg.respond` (handler 금지) · **in-flight metrics + KEDA `metrics-api`**.  
**Non-goals:** 도메인 handler 실행 · PG · MQT · 서비스별 `*-rr` 복원 · subject/queue-group 변경 · JetStream lag scaler · mcp Function에 Core ScaledObject.

---

## 경계

| 항목 | 값 |
|------|-----|
| Deployment | `aura-nats-rpc-bridge` · **ns `aura`** · **replicas ≥ 2**(lab도 ≥2 유지) |
| queue-group | `aura-rpc-bridge` (네 subject 공유) |
| Router / targets | **mcp.tool** → `POST {FISSION_ROUTER_URL}/fission-function/<name>` (기본 `:8889`). **recall/resolve/gateway.quota** → Service HTTP (`service_url_for_subject` · env override · `GATEWAY_QUOTA_URL`→`aura-gateway` `/rpc`) |
| 동시성 | 구독 루프에서 await 금지 — 병렬 dispatch(HOL 금지) · `RPC_MAX_INFLIGHT`(기본 **64**) |
| fetch | 타임아웃(`RPC_FETCH_TIMEOUT_MS` 기본 **25000**) |
| 트레이스 | NATS 헤더 `traceparent`(W3C 형식이 맞을 때만)를 대상 HTTP 헤더로 옮긴다(Router·Service 공통) — 같은 값을 `x-aura-traceparent`에도 싣는다(Fission Router가 `traceparent`를 바꿔 넣음) · 스팬은 만들지 않음 — [`agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §2 |
| 상한 스케일 | `GET /metrics/json` → `{inflight,max_inflight}` · Service `:8080` · KEDA **`metrics-api`** · `minReplicaCount ≥ 2` · `aggregateFromKubeServiceEndpoints`+**sum** · `targetValue`≈`RPC_MAX_INFLIGHT/2` |
| 금지 | handler 로직 · JetStream · scale-to-zero · Prometheus 필수화 · mcp sync Function에 Core ScaledObject |

## Subject → Target

| subject | runtime | Target |
|---------|---------|--------|
| `aura.rpc.memory.recall` | (무시) | Deployment Service `aura-memory-recall` |
| `aura.rpc.control.resolve` | (무시) | Deployment Service `aura-control-resolve` |
| `aura.rpc.gateway.quota` | (무시) | Deployment Service `aura-gateway` `/rpc` |
| `aura.rpc.mcp.tool` | `nodejs` (기본) | Fission `aura-mcp-invoke-rpc` |
| `aura.rpc.mcp.tool` | `python` | Fission `aura-mcp-invoke-rpc-py` |
| `aura.rpc.mcp.tool` | `custom` | payload `function` 접두사 `aura-mcp-invoke-rpc-` |

sync MCP call의 **NATS Core 컨슈머는 이 브리지**다. `aura-mcp-invoke-rpc`는 Router HTTP 타깃(poolmgr Warm)이며 Core `metrics-api` 대상이 아니다.

## 구현

| 경로 | 상태 |
|------|------|
| `src/` (Rust · `aura-nats-rpc-bridge`) | **제품 이미지** · distroless · Service URL 라우팅 · metrics HTTP |
| Node `bridge.js` | **제거됨** |

Deployment는 **deps 포함 이미지**만 사용한다. OrbStack 아이콘은 `dev.orbstack.icon`.

## Commands

```bash
cargo test -p aura-nats-rpc-bridge
docker build -f services/nats-rpc-bridge/Dockerfile -t aura/nats-rpc-bridge:local .
bash deploy/scripts/build-nats-bridge-images.sh
bash deploy/scripts/check-nats-task-bridge.sh
bash deploy/scripts/check-nats-rpc-bridge-scale.sh
bash deploy/scripts/check-memory-control-hardcode.sh
```
