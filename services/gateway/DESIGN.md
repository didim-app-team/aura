# Gateway (내부 설계)

계약: [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 #1 · #13 · #16 · §2 · §2.2 · §3.5 · §7.  
일정: [ROADMAP.md](../../ROADMAP.md) — AG-UI 풀스택 B+.  
와이어: [`deploy/docs/gateway-sse-ws.md`](../../deploy/docs/gateway-sse-ws.md) · [`deploy/docs/gateway-fair-queue.md`](../../deploy/docs/gateway-fair-queue.md).

**이 문서 범위:** `run_id`(UUIDv7) · principal · **AG-UI pass-through(+seq/`after_seq`)** · 레거시 Aura 번역(이행기) · **`aura.control` 업링크** · Token Bucket + max_inflight · terminal/`cancel` `release` · **`aura.rpc.gateway.quota` Service HTTP** (`POST /rpc` peek/reset).  
**Non-goals:** F1 subject 샤딩 · live LLM · `mcp_invoke` · UX JetStream화 · Gateway의 `aura.rpc.*` 직접 구독(브리지만).  
우회 재확인: [`../agent-invoke/DESIGN.md`](../agent-invoke/DESIGN.md) (`rateLimiter` 주입).

---

## 경계

| 항목 | 값 |
|------|-----|
| 역할 | 쿼터 → resolve `runtime` stamp → `run_id` → `aura.tasks.agent.invoke` publish; `aura.stream` AG-UI(+seq) pass-through(누락 `seq`는 pump에서 단조 스탬프); 업링크→`aura.control.<run_id>` |
| 클라이언트 SoR | AG-UI (WS 양방향 권장 · SSE+POST · `?after_seq=`) |
| 하향 | Agent AG-UI emit 검증/중계 · 레거시 Aura는 이행기 번역 |
| 제어 | exact `aura.control.<run_id>` · cancel → agent + inflight release · 평가 principal `aura-eval`의 `hitl.request`는 사람 없이 자동 승인·서명. `aura-eval` 요청은 `X-Aura-Eval-Job-Token` TokenReview(`aura-eval-job` · audience `aura-gateway`)가 통과해야 한다 |
| 실행 계급 | **상시** Deployment · **ns `aura`** (목표 HA ≥2 · **현재 1대 고정** — `RunRegistry`·`RunHub`·승인 대기가 파드 메모리 · [`gateway-fair-queue.md`](../../deploy/docs/gateway-fair-queue.md#gateway를-2대로-늘리기-전에)). Fission **MQT** / **scale-to-zero** **금지** |
| 이미지 | `aura/gateway:local` · Rust distroless |
| PG | **없음** |
| 인가 | `run_id` 소유 principal만 구독·업링크 · Principal=`aura-principal` (`src/authn.rs` · Bearer JWT만 · 헤더는 lab bypass에서만 · IdP 클라이언트 금지 · [`chat-authn-edge.md`](../../deploy/docs/chat-authn-edge.md)) |
| 스트림/제어 | exact `aura.stream.<run_id>` / `aura.control.<run_id>` — **와일드카드** 금지 |

---

## HTTP 표면

| 메서드 | 경로 | 의미 |
|--------|------|------|
| `POST` | `/rpc` (· `/`) | `aura.rpc.gateway.quota` · body `{op,tenant_id}` → peek/reset · rpc-bridge 전용 |
| `POST` | `/v1/agent/invoke` | quota → `run_id` → publish → **202** / **429** / **503** `quota_unavailable`(KV 장애 · `retry_after_ms`) |
| `GET` | `/v1/runs/:run_id/events` | SSE · AG-UI 하향 · `?after_seq=` replay · 정리된 실행은 **404** `run_not_found` |
| `GET` | `/v1/runs/:run_id/ws` | WebSocket · AG-UI 양방향 |
| `POST` | `/v1/runs/:run_id/control` | 업링크(SSE 클라이언트) → `aura.control` |
| `GET` | `/readyz` | readiness · NATS에 연결돼 있을 때만 200, 아니면 503 `nats_unavailable` |
| `GET` | `/healthz` | liveness · 프로세스가 응답하면 200(NATS와 무관) |

**NATS 연결:** 시작할 때 NATS가 없어도 뜨고, 연결될 때까지 계속 시도한다. 끊긴 뒤에도 같다. 그동안 invoke는 **503** `nats_unavailable`(`retry_after_ms`)이다. URL이나 TLS 파일이 잘못된 경우만 시작을 멈춘다. 끊긴 동안 지나간 스트림 프레임은 Core라서 다시 오지 않는다.

**실행 정리(`src/run_hub.rs`):**

| 언제 | 처리 |
|------|------|
| 종료 프레임을 받음 | 구독을 바로 닫고, **300초**(`AURA_RUN_KEEP_SECS`) 동안 다시 읽을 수 있게 둔 뒤 버퍼와 소유 기록을 지운다 |
| 마지막 프레임 뒤 900초(`RUN_EXPIRY_MS`) 동안 아무것도 오지 않음 | `RUN_ERROR`(`code: run_lost`)를 붙여 끝내고 quota 자리를 비운다. 그 뒤는 위와 같다 |
| task publish 실패 | 바로 지운다 |

버퍼 크기 상한은 없다. 끝난 실행이 300초 안에 많이 쌓이면 파드 메모리 상한(256Mi)에 닿을 수 있다.

---

## 모듈

| 파일 | 역할 |
|------|------|
| `src/lib.rs` | submit/SSE/WS/control · authorize · release |
| `src/ag_ui.rs` | AG-UI pass-through · `stamp_missing_seqs` · SeqBuffer · RunAgentInput normalize · 레거시 번역 · uplink |
| `src/run_hub.rs` | `RunHubs` — 실행별 프레임 버퍼 · 구독 · 끝난 실행 정리 |
| `src/rate_limit.rs` | TenantRateLimiter · 실행 만료 · 해제 재시도 · InflightReleaseOnce · SseCancelRelease |
| `src/quota_kv.rs` | 카운터 저장소 — `JetStreamKv`(운영) · `MemoryKv`(테스트) |
| `src/run_trace.rs` | `RunSpans` — 런 루트 스팬 `agent.run`(호출자 `traceparent` 자식 · 없으면 새 트레이스) · task NATS 헤더 `traceparent` · done/error 이벤트에서 종료·송신(`aura.otel.traces`) · 미종료 최대 4096·1시간 — [`agent-observability-phoenix.md`](../../deploy/docs/agent-observability-phoenix.md) §2.1 |
| `src/main.rs` | axum · pump · NATS pub control |
| `src/parity_tests.rs` | UUIDv7 · 인가 · AG-UI 번역 · control · 429 |
| `tests/quota_kv.rs` | 실제 nats-server로 재시작·동시 요청·만료·장애 (`smoke-gateway-quota-kv.sh`) |
| `tests/recovery.rs` | 실제 nats-server로 늦은 시작·재연결·실행 정리·로그 (`smoke-gateway-recovery.sh`) |

---

## HITL 결정 증인 (`src/approval.rs`)

설계 정본: [`deploy/docs/hitl-approval.md`](../../deploy/docs/hitl-approval.md) §4.3 · §5 · 계약 §1 #22.

| 항목 | 설계 |
|------|------|
| 대기 interrupt | pump가 `CUSTOM hitl.request`를 pass-through할 때 per-run 상태에 `{id, toolCallId, server, version, tool, args_sha256, expiresAt}` 기록 — `args_sha256`은 **이벤트의 `metadata.args`로 Gateway가 직접 JCS 해시**(에이전트 값 불신) |
| 업링크 `hitl.resume` | 소유 principal 인가(1단계 `approver=self`) → 대기·미만료 확인(아니면 `409 interrupt_not_pending`) → `approve`=기록 해시 · `edit`=`payload.args` 해시 → Ed25519 증명 발급 → `approval` 첨부해 `aura.control.<run_id>` publish → 대기 항목 제거 |
| 이벤트 | `aura.events.agent.hitl.decided` (해시·결정자만 · 인자·comment 원문 없음) |
| 키 | 비밀키 Secret `aura-hitl-signing`(`kid` 로테이션 · 구키 검증 기간 공존) · 공개키 ConfigMap은 `mcp_invoke`에 배포 · env `AURA_HITL_SIGNING_KEY`(PEM). 없으면 승인·편집만 `503 approval_signing_unavailable`, 읽을 수 없는 키면 기동 실패 |
| 오류 | `409 interrupt_not_pending` · `400 decision_invalid\|approval_args_invalid\|approval_args_too_large\|comment_too_long`(대기 유지 · 다시 답할 수 있음) · `503 approval_signing_unavailable` |
| 허용 이벤트 | 3단계 `REASONING_*` 추가 예정 |
| PG | 여전히 없음 — 대기 interrupt는 `RunRegistry`와 같은 replica 로컬 상태(`after_seq` buffer와 동일 수명). 현행 업링크 인가도 같은 replica를 전제하므로 새 제약은 아니다. 멀티 replica 공유는 registry·`after_seq` buffer와 함께 옮긴다(후속 · 쿼터 카운터만 JetStream KV로 이관됨) |

---

## Commands

```bash
bash deploy/scripts/build-gateway-images.sh
bash deploy/scripts/check-gateway-sse-ws.sh
bash deploy/scripts/check-gateway-fair-queue.sh
bash deploy/scripts/check-gateway-quota-rpc.sh
bash deploy/scripts/check-gateway-inflight-release.sh
bash deploy/scripts/smoke-gateway-quota-kv.sh   # nats-server 필요 (NATS_SERVER_BIN)
bash deploy/scripts/smoke-gateway-recovery.sh   # 위와 같음 · rpc-bridge·auth 로그 포함
SMOKE_GATEWAY_AGENT_INVOKE_STATIC=1 bash deploy/scripts/smoke-gateway-agent-invoke.sh
bash deploy/scripts/smoke-gateway-agent-invoke.sh
SMOKE_GATEWAY_AFTER_SEQ_STATIC=1 bash deploy/scripts/smoke-gateway-after-seq.sh
bash deploy/scripts/smoke-gateway-after-seq.sh
cargo test -p aura-gateway
docker build -f services/gateway/Dockerfile -t aura/gateway:local .
```
