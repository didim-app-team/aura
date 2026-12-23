# Gateway · inflight `release` + `agent_invoke` bypass re-check (M3 · §2.2)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #16 · §2.2.  
일정: [ROADMAP.md](../../ROADMAP.md) M3.  
Fair Queue 본문: [`gateway-fair-queue.md`](gateway-fair-queue.md).  
우회 진입: [`agent-invoke-mqt.md`](agent-invoke-mqt.md) · [`../../services/agent-invoke/DESIGN.md`](../../services/agent-invoke/DESIGN.md).

**이 문서 범위:** terminal subject/frame → `release` · 멱등 감산 · **`ensureAdmitted` 우회 재확인**.  
**Non-goals:** done/error 구독 별도 Deployment · F1 샤딩 · sandbox · live LLM.

---

## Terminal → inflight 감산

| 소스 | 트리거 | API |
|------|--------|-----|
| Core stream pump | `aura.stream.<run_id>` frame `run.completed` \| `error` | `InflightReleaseOnce::release_once` (live `main.rs` pump) |
| SSE client | 연결 Drop / Abort (**취소**) | `SseCancelRelease` Drop → `release_once` |
| SSE/lib bridge | terminal frame 전달 | `open_stream_bridge` → `rateLimiter.release` |
| done/error event | `aura.events.agent.invoke.done` \| `aura.events.agent.invoke.error` | `release_inflight_from_event` (live NATS 구독 · `will_retry: true`인 error는 재시도가 남아 건너뜀) |

- `release`는 `runs[run_id]` 제거 — **멱등** (`InflightReleaseOnce` + limiter 이중 호출도 1회만 감산). KV에 닿지 못하면 뒤에서 재시도([`gateway-fair-queue.md`](gateway-fair-queue.md#kv에-닿지-못할-때)).
- live 배선: [`services/gateway/src/main.rs`](../../services/gateway/src/main.rs) · 단위: `cargo test -p aura-gateway`.

### 자동 만료 (900초)

done/error 구독은 Core라서 Gateway가 내려가 있는 동안의 이벤트는 다시 오지 않는다. 카운터가 JetStream KV에 남으므로 재시작해도 자리가 비워지지 않는다. 그래서 `runs[run_id]`에 만료 시각을 저장하고, 읽을 때 지난 항목을 뺀다(`RUN_EXPIRY_MS`).

| 값 | 근거 |
|----|------|
| 정상 실행 170초 | task-bridge 시작 재시도 60초(`TASK_START_WINDOW_MS`) + invoke 제한 110초 · 실행은 첫 전달에서만 |
| bridge 비정상 종료 약 320초 | 위 170초 + 마지막 heartbeat 뒤 `AckWait` 150초가 지나 재전달되면 실행 없이 error (`AckWait`은 heartbeat로 연장되므로 실행 시간의 상한이 아님) |
| 이전 bridge 700초 | 실행 5회 × 110초 + `AckWait` 150초 — at-most-once 이전 이미지가 떠 있는 동안에도 일찍 풀리지 않게 |
| 여유 200초 | 큐 대기·전달 지연 |

- done/error 이벤트는 Core publish라 드물게 유실될 수 있다. 이 경우도 만료가 정리한다.
- 늦게 온 done은 이미 만료된 항목이라 아무것도 바꾸지 않는다(다른 실행의 자리를 풀지 않음).
- **한계:** 만료는 Gateway가 task를 발행한 때부터 잰다. 큐가 밀리거나 bridge가 내려가 있어 시작 전 대기까지 합쳐 900초를 넘긴 실행은 끝나기 전에 자리가 풀린다. 그동안 한도보다 많이 돌 수 있다.
- 급하면 Admin의 quota reset으로 바로 비운다.
- 시작 재시도·invoke 제한 시간·`AckWait`을 늘리면 `RUN_EXPIRY_MS`도 함께 올린다(버킷 항목 수명 1시간보다 짧아야 함).

---

## 우회 publish · `ensureAdmitted`

Gateway 없이 `aura.tasks.agent.invoke`에 task가 올 수 있다.

| 경로 | 동작 |
|------|------|
| Gateway 제출 | `tryAcquire`로 `runs[run_id]` 등록 후 publish |
| `agent_invoke` 진입 | injectable `rateLimiter.ensureAdmitted(tenant_id, run_id)` — **동일 KV** `quota.{tenant_id}` |
| 이미 등록된 `run_id` | `ensureAdmitted` **멱등 통과** (추가 토큰 소모 없음) |
| 우회·초과 | HTTP **429** · body `type: agent.invoke.error` · **poison** (턴/RPC 미실행 · 재큐 금지) |
| 미주입 (**현재 모든 배포**) | noop — 배포된 `agent_invoke`는 KV를 읽지 않아 우회 publish를 막지 못함 |

구현: [`services/gateway/src/rate_limit.rs`](../../services/gateway/src/rate_limit.rs) · [`services/agent-invoke/handler.js`](../../services/agent-invoke/handler.js).

---

## 검증

```bash
bash deploy/scripts/check-gateway-inflight-release.sh
cargo test -p aura-gateway
node services/agent-invoke/handler.selftest.js
```