# Gateway · 테넌트 Fair Queue / Rate Limiting (M3 · §2.2)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #16 · §2.2.  
일정: [ROADMAP.md](../../ROADMAP.md) M3.  
내부: [`../../services/gateway/DESIGN.md`](../../services/gateway/DESIGN.md).  
제출/SSE: [`gateway-sse-ws.md`](gateway-sse-ws.md).  
**done/error 감산 · 우회 재확인:** [`gateway-inflight-release.md`](gateway-inflight-release.md).

**이 문서 범위:** Token Bucket + max_inflight · 쿼터 키/상태(CAS KV) · 429 · 노이지 픽스처 · `tryAcquire`/`release` API.  
**Non-goals:** Gateway 다중 replica(아래 참고) · done/error 구독 Deployment · F1 subject 샤딩 · live LLM · sandbox.  
terminal `release` / `ensureAdmitted` 우회 재확인은 [`gateway-inflight-release.md`](gateway-inflight-release.md).

---

## 집행 위치

1. 클라이언트 → Gateway `POST /v1/agent/invoke`.
2. Gateway가 `tenant_id`에 대해 **Token Bucket** + **max_inflight** 검사 (`rateLimiter.tryAcquire`).
3. 통과 시에만 `run_id` 등록 + `aura.tasks.agent.invoke` publish.
4. 거부 → **429** (`rate_limited` | `max_inflight_exceeded`) · JetStream 미적재 · `retry_after_ms`.
5. 완료/실패 시 `rateLimiter.release(tenant_id, run_id)` — 상세 훅은 [`gateway-inflight-release.md`](gateway-inflight-release.md).

---

## 기본 플랜 수치 (M3 DESIGN 초안)

| 필드 | 값 | 비고 |
|------|-----|------|
| `ratePerSec` | **10** | 지속 토큰 충전 |
| `burst` | **30** | 버킷 상한 |
| `maxInflight` | **20** | 동시 `run_id` |

---

## 상태 저장 (JetStream KV)

| 항목 | 계약 |
|------|------|
| 버킷 | `aura_quota` · file · history 1 · replica 1(NATS가 1대) · 항목 수명 1시간 |
| 만드는 쪽 | **Gateway** — 첫 요청 때 없으면 만들고, 있으면 설정을 바꾸지 않고 그대로 쓴다. 배포 전에 따로 만들 필요 없음 |
| 키 | `quota.{tenant_id}` · `[A-Za-z0-9_-]` 밖의 문자가 있으면 `quota.=` + base64url(`tenant_id`) (두 형태는 겹치지 않음) |
| 값 | `{ tokens, updated_at_ms, runs: { [run_id]: 만료 시각(ms) } }` · inflight = 만료되지 않은 `runs` 수 |
| 갱신 | revision CAS · 충돌하면 짧게 흩어서 다시 읽고 재시도(최대 32회) → 그래도 안 되면 `503 quota_cas_contention` |
| 실행 만료 | 시작 후 **900초** — 근거는 [`gateway-inflight-release.md`](gateway-inflight-release.md#자동-만료-900초) |
| 메모리 구현 | `MemoryKv`는 단위 테스트 전용. 실행 중인 Gateway가 메모리로 되돌아가는 경로는 없다 |
| 금지 | Redis를 큐 대용으로 쓰지 않음(§1.1) |

항목 수명 1시간은 안 쓰는 테넌트를 치우는 용도다. 1시간 동안 갱신이 없으면 실행은 모두 만료됐고 토큰도 가득 찬 상태라, 항목이 없는 것과 같다.

### KV에 닿지 못할 때

- 새 요청은 **통과시키지 않는다** — `503 quota_unavailable` + `retry_after_ms: 1000` · task 미발행. 판단 한 번은 CAS 재시도를 포함해 3초까지만 기다린다.
- NATS 전체가 끊기면 쿼터보다 앞선 `control.resolve` 호출이 먼저 실패해 `502 resolve_transport:…` + `retry_after_ms`가 나간다.
- 저장은 됐는데 응답만 못 받은 경우, 거절한 요청의 자리를 뒤에서 되돌린다.
- 완료 시 해제가 실패하면 뒤에서 1·2·4·8·16·32초 간격으로 다시 시도한다. 그래도 안 되거나 그사이 Gateway가 재시작하면 만료가 정리한다.
- 다시 연결되면 재시작 없이 이어서 쓴다. 버킷이 지워졌으면 다시 만든다.

### 연결과 권한

Gateway의 기존 NATS 연결을 그대로 쓴다(mTLS 포함 · 추가 설정 없음). 지금 NATS에는 계정별 권한이 없다. 권한을 도입하면 Gateway 계정에 아래가 필요하다(스모크가 이 권한만 가진 사용자로 돈다).

- publish: `$KV.aura_quota.>` · `$JS.API.DIRECT.GET.KV_aura_quota.>` · `$JS.API.STREAM.INFO.KV_aura_quota` · `$JS.API.STREAM.CREATE.KV_aura_quota`
- subscribe: `_INBOX.>`

### Gateway를 2대로 늘리기 전에

이 저장소는 **요청 제한과 inflight만** 공유한다. 아래는 아직 파드 메모리라서 지금 늘리면 요청이 다른 파드로 갈 때 실패한다. `replicas: 1`을 유지한다.

| 남은 상태 | 2대에서 생기는 일 |
|-----------|-------------------|
| 실행 정보 `RunRegistry` | 실행을 받지 않은 파드는 소유자를 몰라 SSE·WS·control을 거절 |
| `after_seq` 버퍼 `RunHub` | 다른 파드로 재연결하면 이미 지나간 프레임을 다시 못 받음 |
| 승인 대기 | 다른 파드로 간 승인 응답이 `interrupt_not_pending` |

---

## Admin peek/reset (`aura.rpc.gateway.quota`)

| 항목 | 계약 |
|------|------|
| 요청자 | `aura-control-admin` → NATS Core RR |
| 구독 | `aura-nats-rpc-bridge`만 → Gateway `POST /rpc` |
| body | `{ "op": "get"\|"reset", "tenant_id": "<uuid>" }` |
| get | `{ tenant_id, present, tokens, inflight, run_count, updated_at_ms, limits:{ratePerSec,burst,maxInflight} }` |
| reset | counters만 초기화(tokens=`burst`, inflight=0, runs={}) · 진행 중인 실행도 세지 않게 됨 · 한도 불변 · `{ ok, reset, tenant_id }` |
| KV 장애 | `503` · `{ ok: false, error: "quota_unavailable" }` |

---

## Fairness (V3.2)

- 버킷/inflight가 비면 **해당 테넌트만** 429 — 다른 `tenant_id` publish는 막지 않는다.
- 노이지 픽스처: A가 rate/inflight를 소진해도 B는 202 + publish 성공 (`cargo test -p aura-gateway`).

---

## 모듈

| 심볼 | 역할 |
|------|------|
| `src/quota_kv.rs` | `JetStreamKv`(운영) · `MemoryKv`(테스트) · 버킷 설정 |
| `TenantRateLimiter::new(kv, limits, now_ms)` | `try_acquire` / `release` / `peek` / `reset_counters` |
| `try_acquire(tenant, run_id)` | CAS 루프로 토큰 1 + inflight 1 예약; 동일 `run_id` 멱등 |
| `release(tenant, run_id)` | 멱등 감산 · 실패하면 뒤에서 재시도 |
| `submitAgentInvoke` | tryAcquire 실패 시 publish 금지; publish 실패 시 release |

---

## 검증

```bash
bash deploy/scripts/check-gateway-fair-queue.sh
bash deploy/scripts/check-gateway-inflight-release.sh
bash deploy/scripts/smoke-gateway-quota-kv.sh   # 로컬 nats-server: 재시작·동시 요청·만료·장애·Gateway 2개
cargo test -p aura-gateway
```
